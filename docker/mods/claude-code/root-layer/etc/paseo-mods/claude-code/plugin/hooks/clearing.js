/**
 * After a pause longer than the prompt cache's lifetime the whole conversation is read and cached anew. The main
 * conversation's first request after such a pause asks the API to leave out old tool results (the context edit
 * clear_tool_uses_20250919), and every later request asks for the same ones, so that what is cached then stays valid.
 * The API does it, not the plugin: a message changed here would void the model's earlier thinking.
 * The model reads "<system>Function result was cleared</system>" in their place; the calls themselves stay.
 */
const EDIT = "clear_tool_uses_20250919";
// What stays, newest first, and the least worth clearing, in tokens: the amounts of the calculation over 14,642 recorded
// sessions by which this saves 3% of the input cost of main sessions, and 7% of those with 100 requests or more.
const KEPT = 20_000;
const LEAST = 2_000;
// measured on 13,717 tool results of recorded sessions, by what each added to the next request
const CHARACTERS_PER_TOKEN = 2.25;
const IMAGE = 1_500;
// their results hold what the person answered
const ANSWERS = ["AskUserQuestion", "ExitPlanMode"];
const MONTH = 30 * 24 * 3600_000;

// --- the calls up to which results are cleared -------------------------------------------------------------
// Kept in the plugin's store by the call's id, as it stands in every copy of the conversation: it holds after a resume
// or a fork, and no more after a compaction, /clear or a rewind to before it. OFF stands for one the API refused.
const OFF = "off";
let points; // id -> { at, state }
async function loadPoints($) {
  points ??= (await $.store.get("points")) ?? {};
}
async function savePoint($, id, state) {
  const now = await $.clock.now();
  for (let isSet = false; !isSet; ) {
    const { value = {}, version } = await $.store.get("points", { isVersioned: true });
    // a point is of use only while its cache lives, which each request prolongs
    const recent = Object.entries(value).filter(([, { at }]) => now - at < MONTH);
    const all = { ...Object.fromEntries(recent), [id]: { at: now, state } };
    ({ isSet } = await $.store.set("points", all, { ifVersion: version }));
    if (isSet) points = all;
  }
}

// --- the pause -----------------------------------------------------------------------------------------------
const UNIT = { m: 60_000, h: 3600_000 };
/** Whether the request asks for a cache that lives an hour or longer. */
const isLongCached = ({ system, messages }) =>
  [system, ...messages.map((m) => m.content)].flat().some((b) => millisecondsIn(b?.cache_control?.ttl) >= UNIT.h);
const millisecondsIn = (ttl) => {
  const [, n, unit] = ttl?.match(/^(\d+)([mh])$/) ?? [];
  return n ? n * UNIT[unit] : 0;
};
// part of a row of the transcript, as Claude Code writes it, and more than its length
const ANSWER = /(?:"promptCacheRequested":"(\w+)",)?"type":"assistant","uuid":"[^"]*","timestamp":"([^"]+)"/g;
const ROW_PART = 250;
// the most that can be read at once
const PIECE = 4_000_000;
/** When the cache of the transcript's last answer ends, or undefined when it has none. */
async function endInTranscript($) {
  const { transcriptPath } = await $.session.info();
  const { size } = await $.fs.stat(transcriptPath);
  for (let end = size, offset = size; offset > 0; end = offset + ROW_PART) {
    offset = Math.max(0, end - PIECE);
    const [, ttl, at] = [...(await $.fs.read(transcriptPath, { offset, length: end - offset })).matchAll(ANSWER)].at(-1) ?? [];
    if (at) return Date.parse(at) + millisecondsIn(ttl ?? "1h");
  }
  return undefined;
}
/** When the main conversation's cache ends unless a request reads it first. */
export async function cacheEnd($) {
  // known from the first answer of this process on
  return (await $.session.usage()).promptCache?.expiresAt ?? (await endInTranscript($));
}
/** Whether it is gone. */
export async function isCacheGone($) {
  return (await $.clock.now()) > (await cacheEnd($));
}

// --- what is cleared ------------------------------------------------------------------------------------------
const blocksOf = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : [content ?? []].flat());
const textOf = (b) => b.text ?? b.source?.data ?? (Array.isArray(b.content) ? b.content.map(textOf).join("") : "");
const tokens = (content) => blocksOf(content).reduce((sum, b) => sum + (b.type === "image" ? IMAGE : textOf(b).length / CHARACTERS_PER_TOKEN), 0);
// The API passes over a result that is hardly longer than the line it would put there, also when it counts the calls to
// keep: one of up to 46 bytes, or 44 of an error. An empty one it counts. Not documented; measured on 2027-01-02.
const isCounted = ({ content, is_error: isError }) => {
  const blocks = blocksOf(content);
  const size = new TextEncoder().encode(blocks.map(textOf).join("")).length;
  return blocks.some((b) => b.type === "image") || (size === 0 && blocks.every((b) => b.type === "text")) || size > (isError ? 44 : 46);
};
/** The calls that the API counts, in order, as [id, tokens of the result, whether the model has replied since]. Those of
 * tools it runs itself are among them. */
const callsIn = (messages) => {
  const lastReply = messages.findLast((m) => m.role === "assistant");
  const isLast = new Set(Array.isArray(lastReply?.content) ? lastReply.content : []);
  const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const results = new Map(blocks.filter((b) => b.tool_use_id).map((b) => [b.tool_use_id, b]));
  return blocks
    .filter((b) => /tool_use$/.test(b.type) && !ANSWERS.includes(b.name))
    .filter((b) => b.type !== "tool_use" || (results.has(b.id) && isCounted(results.get(b.id))))
    .map((b) => [b.id, tokens(results.get(b.id)?.content), !isLast.has(b)]);
};
/** How many calls to clear when only the newest results stay, and all that the model has not seen yet: `cleared` again when
 * little would be gained. */
const clearable = (calls, cleared) => {
  const seen = calls.filter(([, , isSeen]) => isSeen).length;
  let n = calls.length;
  for (let kept = 0; n > 0 && (kept < KEPT || n > seen); ) kept += calls[--n][1];
  const gain = calls.slice(cleared, n).reduce((sum, [, size]) => sum + size, 0);
  return gain > LEAST ? n : cleared;
};

let isClearing = false; // the last request of the main conversation had the edit
let isThreadRefused = false; // the last one continued a thread and was refused
let failures = 0; // in a row, of requests with the edit
/** The body of a request of the main conversation; null for another, a subagent's and a side request included. */
const mainRequest = ({ url, init }) => {
  if (typeof init?.body !== "string" || !/\/v1\/messages(?:\?|$)/.test(url)) return null;
  if (Object.hasOwn(init.headers, "x-claude-code-agent-id")) return null;
  const request = JSON.parse(init.body);
  // a request for a title or the like has none
  return request.tools?.length ? request : null;
};
export const isMainRequest = (e) => mainRequest(e) !== null;
/** The request with the edit, and the call it clears up to, or null when it goes as it is. */
async function cleared($, e) {
  const request = mainRequest(e);
  // or a Claude Code that does this itself
  if (!request?.context_management?.edits || request.context_management.edits.some((edit) => edit.type === EDIT)) return null;
  const { edits } = request.context_management;
  const { body } = e.init;
  const isPaused = isLongCached(request) && (await isCacheGone($));
  // such a request has the new messages only
  const isContinued = request.thread?.type === "continue";
  if (isContinued && !isPaused && !isClearing) return null;
  await loadPoints($);
  const calls = callsIn(isContinued ? await $.session.messages({ as: "api" }) : request.messages);
  const last = calls.findLastIndex(([id]) => Object.hasOwn(points, id));
  if (last >= 0 && points[calls[last][0]].state === OFF) return null;
  const n = isPaused ? clearable(calls, last + 1) : last + 1;
  isClearing = n > 0;
  if (!isClearing) return null;
  const point = calls[n - 1][0];
  if (n !== last + 1) await savePoint($, point, "on");
  const edit = {
    type: EDIT,
    trigger: { type: "input_tokens", value: 1 },
    keep: { type: "tool_uses", value: calls.length - n },
    exclude_tools: ANSWERS,
  };
  // in the text, as writing the request anew could change how a number stands in an earlier call
  const key = '"context_management":';
  const before = key + JSON.stringify(request.context_management);
  const at = body.lastIndexOf(before);
  if (at < 0) return null;
  const after = key + JSON.stringify({ ...request.context_management, edits: [...edits, edit] });
  return {
    point,
    isThread: request.thread !== undefined,
    request: { ...e, init: { ...e.init, body: body.slice(0, at) + after + body.slice(at + before.length) } },
  };
}

const answerOf = (response) => response.value ?? response;
/** Sends one of Claude Code's requests, with the edit where it belongs. */
export async function sendCleared($, e, next) {
  const edited = await cleared($, e).catch(() => null);
  if (!edited) return next(e);
  const { point, isThread, request } = edited;
  // The API refuses the edit in a thread. Claude Code then sends the whole conversation at once, and goes on without
  // threads; if it did not, the edit is given up.
  if (isThread && !isThreadRefused) {
    const response = await next(request);
    isThreadRefused = answerOf(response).status === 400;
    return response;
  }
  if (!isThread) {
    isThreadRefused = false;
    const response = await next(request);
    const { ok, status } = answerOf(response);
    failures = ok ? 0 : failures + 1;
    // refused, or failed again and again; not a matter of sign-in, limits or an overloaded API
    const isRefused = [400, 404, 413, 422].includes(status) || (status === 500 && failures > 2);
    if (!isRefused) return response;
  }
  const response = await next(e);
  if (answerOf(response).ok) await savePoint($, point, OFF).catch(() => {});
  return response;
}

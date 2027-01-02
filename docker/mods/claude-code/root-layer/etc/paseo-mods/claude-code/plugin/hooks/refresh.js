/**
 * When the main conversation has been idle for longer than its prompt cache lives, what Claude Code put in it on its own
 * is brought up to date: each text once, in today's words (newest.js), without those that this plugin leaves out, and the
 * system prompt and tool descriptions as they are today. It takes no request. The cache has to be written again in any
 * case, and is then written once, with less in it. What the person typed, the replies and the tool calls stay. The model's
 * earlier thinking goes, as with a compaction, if anything before it changes.
 * While the cache lives nothing earlier is touched.
 */
import { cacheEnd, isCacheGone, mainRequest } from "./clearing.js";
import { kindOf, newest } from "./newest.js";
import { SLOW_COMMAND, bare } from "./repeats.js";

const SILENT = "silent_turn_reminder";
// null, or what has been found since the refresh began: the texts in the conversation, and whether each was asked about
let refresh = null;
let today = {};
export const isRefreshing = () => refresh !== null;

/** Has Claude Code ask again about all it has sent, before its next request. */
export async function beginRefresh($) {
  if (refresh || !(await isCacheGone($))) return;
  refresh = {};
  $.ui.invalidate("prompt.context");
  $.ui.invalidate("prompt.section");
  $.ui.invalidate("tool.describe");
  $.ui.invalidate("prompt.attachment");
}
/** Called with each request that was sent: the main conversation's ends the refresh. */
export const endRefresh = (e) => {
  if (refresh && mainRequest(e)) refresh = null;
};

let timer;
let hasBackgroundWork = false;
/** Takes the shells and the other work that go on after a turn. */
export const noteBackground = (tasks = []) => {
  hasBackgroundWork = tasks.length > 0;
};
/** Begins the refresh when the session has been idle until its cache is gone. Work, also in the background, and a
 * question that waits for the person are not idle. */
export function watchPause($, status) {
  timer?.cancel();
  timer = undefined;
  if (status === "idle" && !hasBackgroundWork) arm($).catch(() => {});
}
async function arm($) {
  const end = await cacheEnd($);
  if (end === undefined) return;
  const left = end - (await $.clock.now());
  if (left < 0) await beginRefresh($);
  // a request moves the end, so it is read again then
  else timer = $.clock.after(left + 1, () => arm($).catch(() => {}));
}

// what Claude Code leaves out of an instruction file, and how much of a MEMORY.md it loads; the rest it cuts off itself
const UNSENT = [/^---\n[\s\S]*?\n---\n/, /^<!--[\s\S]*?-->\s*?\n/gm];
const MEMORY_LINES = 200;
const MEMORY_SIZE = 25_000;
/** The instruction files as they are now: in a running process Claude Code has them from its start on. */
export async function readAgain($, files) {
  const read = async (file) => {
    const raw = await $.fs.read(file.path).catch(() => null);
    if (raw === null) return file;
    const content = UNSENT.reduce((text, part) => text.replace(part, ""), raw);
    if (file.kind !== "memory") return { ...file, content };
    return raw.length > MEMORY_SIZE || raw.split("\n").length > MEMORY_LINES ? file : { ...file, content: content.trim() };
  };
  return Promise.all(files.map(read));
}

const contextText = (blocks, tail) => blocks.map(({ name, text }) => `# ${name}\n${text}`).join("\n") + tail;
/** Takes the instruction files and the session's context as Claude Code would give them now. */
export const noteToday = (blocks) => {
  // the instruction files and the date have texts of their own
  const others = blocks.filter((b) => b.name !== "claudeMd" && b.name !== "currentDate");
  today = { instructions: blocks.find((b) => b.name === "claudeMd")?.text, others };
};

const CONTEXT_HEAD = "As you answer the user's questions, you can use the following context:\n";
const CONTEXT_TAIL = /\n\nClaude Code attached this context automatically;[^\n]*$/;

const MARKED = /<claude-code-automatic-text note="[^"]*">\n([\s\S]*?)\n<\/claude-code-automatic-text>/g;
/** Claude Code's texts in the conversation, in order: with this plugin's mark, or from before it had one. */
const automaticIn = (messages) =>
  messages.flatMap(({ role, content }) =>
    (Array.isArray(content) ? content.map((b) => b.text ?? "") : [content]).flatMap((text) => {
      const marked = [...text.matchAll(MARKED)].map(([, inner]) => bare(inner));
      if (marked.length) return marked;
      return role === "system" || text.startsWith("<system-reminder>") ? [bare(text)] : [];
    }),
  );

const REREAD = /^(?:Instruction files were|The session context was) re-read /;
// where each file begins; the context is one part
const FILE_START = /\n+(?=Contents of \/)/;
const CONTEXT_START = /\n+(?=# \w+\n[\s\S]*$)/;
/** A text that gives files or context anew at a resume, less the parts that stand in the conversation as they are: Claude
 * Code compares them with the copies that it sent first. Null when nothing is left, undefined for any other text. */
export async function onlyChanged($, text) {
  if (!REREAD.test(bare(text))) return undefined;
  const standing = automaticIn(await $.session.messages({ as: "api" })).filter((t) => !REREAD.test(t) || t !== bare(text));
  const now = bare(text);
  const at = now.match(CONTEXT_START)?.index;
  const [head, ...parts] = now.startsWith("Instruction") ? now.split(FILE_START) : [now.slice(0, at), now.slice(at).trim()];
  const isStanding = (part) => standing.findLast((t) => t.includes(part.split("\n", 1)[0]))?.includes(part.trim()) ?? false;
  const changed = parts.filter((part) => !isStanding(part));
  if (parts.length === 0 || changed.length === parts.length) return undefined;
  return changed.length ? [head, ...changed].join("\n\n") : null;
}

/** What a text of Claude Code's becomes: a text, null to leave it out, undefined where the refresh has no say. */
export async function refreshed($, type, text) {
  const now = bare(text);
  // one is about a turn that is over by now
  if (type === SILENT || now.startsWith(SLOW_COMMAND)) return null;
  if (!refresh.texts) {
    refresh.texts = automaticIn(await $.session.messages({ as: "api" }));
    refresh.isDone = refresh.texts.map(() => false);
    refresh.toolNames = (await $.tool.list()).map((t) => t.name);
  }
  const { texts, isDone } = refresh;
  const tail = texts.map((t) => t.match(CONTEXT_TAIL)?.[0]).find(Boolean) ?? "";
  const context = today.others?.length ? CONTEXT_HEAD + contextText(today.others, tail) : null;
  const words = () => newest(texts, { instructions: today.instructions, context, toolNames: refresh.toolNames });
  let at = texts.findIndex((t, i) => t === now && !isDone[i]);
  if (at < 0) {
    // one that Claude Code adds now, before it asks about those that are there; they then take it in
    const kind = kindOf(now);
    if (kind < 0 || !texts.some((t) => kindOf(t) === kind) || isDone.some((done, i) => done && kindOf(texts[i]) === kind)) return undefined;
    at = texts.push(now) - 1;
  } else isDone[at] = true;
  return words()[at];
}

/**
 * When the main conversation has been idle for longer than its prompt cache lives, what Claude Code put in it on its own
 * is brought up to date: each text once, in today's words (newest.js), without those that this plugin leaves out, and the
 * system prompt and tool descriptions as they are today. It takes no request. The cache has to be written again in any
 * case, and is then written once, with less in it. What the person typed, the replies and the tool calls stay. The model's
 * earlier thinking goes, as with a compaction, if anything before it changes.
 * While the cache lives nothing earlier is touched.
 */
import { cacheEnd, isCacheGone, isMainRequest } from "./clearing.js";
import { textsSent } from "./history.js";
import { KINDS } from "./newest.js";
import { SLOW_COMMAND } from "./repeats.js";

const SILENT = "silent_turn_reminder";
// left out, left alone or answered before rowOf is asked: it need not follow these types
const UNASKED = [SILENT, "critical_system_reminder", "queued_command"];
// null, or what has been found since the refresh began
let refresh = null;
let today = { paths: [], others: undefined };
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
  if (refresh && isMainRequest(e)) refresh = null;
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

/** Takes the instruction files and the session's context as Claude Code would give them now. */
export const noteToday = (blocks, files = []) => {
  // the instruction files and the date have texts of their own
  const others = blocks.filter((b) => b.name !== "claudeMd" && b.name !== "currentDate");
  today = { instructions: blocks.find((b) => b.name === "claudeMd")?.text, paths: files.map((f) => f.path), others };
};

const CONTEXT_HEAD = "As you answer the user's questions, you can use the following context:\n";
const CONTEXT_TAIL = /\n\nClaude Code attached this context automatically;[^\n]*$/;
/** The context's text, with the end that Claude Code gave it. */
const contextText = (blocks, texts) => {
  const tail = texts.map(({ words }) => words.match(CONTEXT_TAIL)?.[0]).find(Boolean) ?? "";
  return CONTEXT_HEAD + blocks.map(({ name, text }) => `# ${name}\n${text}`).join("\n") + tail;
};

// Claude Code puts the first tag there in a session that has read an artifact
const OPENING = /^(?:<artifact-content-authored-by-others\/>\s*)?<claude-code-automatic-text note="[^"]*">\n/;
const CLOSING = "\n</claude-code-automatic-text>";
/** A text without this plugin's mark, which stands around it once; its own words can quote it. */
const unmarked = (text) => (OPENING.test(text) && text.endsWith(CLOSING) ? text.slice(text.match(OPENING)[0].length, -CLOSING.length) : text);

/** The parts of a text that open with one of these lines, by the line. Null when a line does not stand there just once. */
const partsOf = (text, heads) => {
  const at = heads.map((head) => `\n${text}`.indexOf(`\n${head}`));
  if (heads.some((head, i) => at[i] < 0 || `\n${text}`.indexOf(`\n${head}`, at[i] + 1) >= 0)) return null;
  const starts = [...at].sort((a, b) => a - b);
  return new Map(heads.map((head, i) => [head, text.slice(at[i], starts[starts.indexOf(at[i]) + 1]).trim()]));
};
const isIn = (text, head) => `\n${text}`.includes(`\n${head}`);
/** A text that gives files or context anew at a resume, less the parts that the model was told last in the same words: Claude
 * Code compares them with the copies that it sent first. Null when nothing is left, undefined where it stays as it is. */
export async function onlyChanged($, type, text) {
  const isFiles = type === "instructions";
  if (!(isFiles ? /^Instruction files were re-read / : /^The session context was re-read /).test(text)) return undefined;
  const known = isFiles ? today.paths.map((path) => `Contents of ${path} (`) : (today.others ?? []).map(({ name }) => `# ${name}\n`);
  const tail = text.match(CONTEXT_TAIL)?.[0] ?? "";
  const withoutTail = (t) => t.replace(CONTEXT_TAIL, "");
  const now = partsOf(withoutTail(text), known.filter((head) => isIn(text, head)));
  const told = (await textsSent($)).filter((t) => t.type === type && t.text !== null).map((t) => withoutTail(unmarked(t.text)));
  // one that is in the conversation already is asked about once more
  if (!now?.size || told.includes(withoutTail(text))) return undefined;
  const isTold = ([head, part]) => {
    const latest = told.findLast((t) => isIn(t, head));
    return latest !== undefined && partsOf(latest, known.filter((h) => isIn(latest, h)))?.get(head) === part;
  };
  const changed = [...now].filter((entry) => !isTold(entry)).map(([, part]) => part);
  if (changed.length === now.size) return undefined;
  const head = text.slice(0, Math.min(...[...now.keys()].map((h) => `\n${text}`.indexOf(`\n${h}`)))).trim();
  return changed.length ? [head, ...changed].join("\n\n") + tail : null;
}

/** The folder in which a command left the shell, where the plugin left that out. */
const untold = ({ snapshot }) => `# Environment update\n - Primary working directory: ${snapshot.workingDirectory}`;
/** What the conversation holds when the refresh begins: the rows that Claude Code asks about, in its order, and by kind
 * its texts as { row, words }, one without a row if it was left out. */
async function takeStock($) {
  const sent = await textsSent($).catch(() => []);
  const rows = sent.filter(({ type, text }) => text !== null && !UNASKED.includes(type));
  const kinds = new Map(Object.values(KINDS).map((kind) => [kind, []]));
  for (const row of sent) {
    const texts = kinds.get(KINDS[row.type]);
    if (texts && row.text !== null) texts.push({ row, words: unmarked(row.text) });
    else if (row.type === "environment" && row.attachment.snapshot?.workingDirectory) texts.push({ words: untold(row.attachment) });
  }
  return { rows, next: 0, kinds, toolNames: (await $.tool.list()).map((t) => t.name) };
}
/** The row that Claude Code asks about: it takes them in order. Undefined for a text that it adds now; those come first. */
const rowOf = (stock, type, text) => {
  const at = stock.rows.findIndex((row, i) => i >= stock.next && row.type === type && row.text === text);
  if (at < 0 || (at > 0 && stock.next === 0 && unmarked(text) === text)) return undefined;
  stock.next = at + 1;
  return stock.rows[at];
};

/** What a text of Claude Code's becomes: a text, null to leave it out, undefined where the refresh has no say. */
export async function refreshed($, type, text) {
  const words = unmarked(text);
  // one is about a turn that is over by now
  if (type === SILENT || words.startsWith(SLOW_COMMAND)) return null;
  // Claude Code asks about several texts at once
  refresh.stock ??= takeStock($);
  const stock = await refresh.stock;
  const row = rowOf(stock, type, text);
  const kind = KINDS[type];
  const texts = stock.kinds.get(kind);
  if (!texts?.some((t) => t.row)) return undefined;
  const context = today.others && (today.others.length ? contextText(today.others, texts) : null);
  const merged = (all) => {
    try {
      return kind.merge(all.map((t) => t.words), { instructions: today.instructions, context, toolNames: stock.toolNames });
    } catch {
      return undefined; // not understood: it stays as it is
    }
  };
  if (!row) {
    if (stock.next > 0) return undefined;
    const added = { words, isNew: true };
    const all = merged([...texts, added]);
    if (all === undefined) return undefined;
    // Claude Code drops a new text that says what the last one of its kind says; that one then stays
    const latest = texts.findLastIndex((t) => t.row || t.isNew);
    if (kind.isLast && all === texts[latest].words) return latest === texts.length - 1 ? null : words;
    texts.push(added);
    return kind.isLast ? all : null;
  }
  const home = kind.isLast ? texts.findLastIndex((t) => t.row || t.isNew) : texts.findIndex((t) => t.row);
  const all = merged(kind.isLast ? texts.slice(0, home + 1) : texts);
  return all === undefined || texts[home].row === row ? all : null;
}

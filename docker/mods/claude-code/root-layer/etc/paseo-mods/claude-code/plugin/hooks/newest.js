/**
 * What Claude Code has put in a conversation on its own, as it would stand there today: each kind of text once, in its
 * newest version. Claude Code leaves an old version where it is and adds the new one, or what has changed, behind it.
 * The kinds are those that the session file names. A merge throws when it does not understand a text.
 */
import { serversNow } from "./repeats.js";

const paragraphs = (text) => text.split(/\n{2,}/).filter((p) => p.trim() !== "");
const unread = (text) => {
  throw new Error(`not understood: ${text.slice(0, 80)}`);
};

const WAS = / \(was .*\)$/;
/** The environment with the later values. Each is a line, " - Shell: bash", and in an update " - Shell: bash (was zsh)". */
const environment = (texts) => {
  if (texts.length === 1) return texts[0];
  const whole = Math.max(0, texts.findLastIndex((text) => text.startsWith("# Environment\n")));
  const keyOf = (line) => line.match(/^ - ([A-Z][\w ]*): /)?.[1] ?? line;
  const lines = texts[whole].split("\n").map((line) => line.replace(WAS, ""));
  for (const line of texts.slice(whole + 1).flatMap((text) => text.split("\n").slice(1)).filter((l) => l.trim() !== "")) {
    if (!line.startsWith(" - ")) unread(line);
    const value = line.replace(WAS, "");
    const at = lines.findIndex((l) => l.startsWith(" - ") && keyOf(l) === keyOf(value));
    if (at >= 0) lines[at] = value;
    else lines.splice(lines.findIndex((l) => l.startsWith(" - ")) + 1, 0, value);
  }
  return lines.join("\n");
};

const itemsOf = (paragraph) => new Map(`\n${paragraph}`.split(/\n(?=- )/).slice(1).map((item) => [item.split(": ", 1)[0], item]));
/** The skills: a later list is whole, or has only skills that are new. */
const skills = (texts) =>
  texts.reduce((before, text) => {
    const [had, has] = [itemsOf(before), itemsOf(text)];
    return [...has.keys()].some((name) => had.has(name)) ? text : [before, ...has.values()].join("\n");
  });
const agents = (texts) => {
  const whole = texts.findLastIndex((text) => text.startsWith("Available agent types for"));
  if (whole < 0) unread(texts[0]);
  const updates = texts.slice(whole + 1);
  const [head, ...rest] = paragraphs(texts[whole]);
  const items = itemsOf(head);
  for (const p of updates.flatMap(paragraphs)) {
    if (p.startsWith("New agent types are now available ")) for (const [name, item] of itemsOf(p)) items.set(name, item);
    else if (p.startsWith("The following agent types are no longer available:")) for (const name of itemsOf(p).keys()) items.delete(name);
    else if (!/^(?:This is ambient context|When you launch multiple agents)/.test(p)) unread(p);
  }
  return [[head.split("\n", 1)[0], ...items.values()].join("\n"), ...rest].join("\n\n");
};

const WAITING = /^The following deferred tools are (?:now )?available via ToolSearch\./;
const NOT_WAITING = /^The following deferred tools are no longer available/;
const WAITING_AGAIN = /^\d+ deferred tools? (?:is|are) available again [^:]*: ([^\n]*)\. Load via ToolSearch/;
const READY = /^The following tools just became available and are ready to use:/;
const NOT_READY = /^The following tools are no longer available(?:\. Do not call them:|: ([^\n]*)\. Do not attempt to call them\.)/;
const LOADED = /^(?:The following tools were|Definitions of the following tools were) loaded earlier in this conversation/;
// each with what stands behind it up to the next of these
const SERVER_STATE = /^The following MCP servers (?:are still connecting|are configured but failed to connect|require authentication) /;
const OPENINGS = [WAITING, NOT_WAITING, WAITING_AGAIN, READY, NOT_READY, LOADED];
/** The tools that wait behind ToolSearch, and the state of the servers as it was told last. */
const tools = (texts) => {
  const lines = new Map();
  const off = new Set();
  const gone = new Set();
  const kept = new Set();
  let head;
  let states = [];
  const nameOf = (line) => line.split(/: | \(\d+\)$/, 1)[0];
  const namesIn = (p, inLine) => (inLine?.split(", ") ?? p.split("\n").slice(1)).map(nameOf);
  /** The names that a line stands for: "mcp__server__*" for all of a server. */
  const known = (name) => (name.endsWith("*") ? [...lines.keys()].filter((n) => n.startsWith(name.slice(0, -1))) : [name].filter((n) => lines.has(n)));
  const again = (name) => (known(name).length ? known(name) : unread(name));
  for (const text of texts) {
    states = [];
    let isState = false;
    for (const p of paragraphs(text)) {
      if (!SERVER_STATE.test(p) && OPENINGS.some((opening) => opening.test(p))) isState = false;
      if (WAITING.test(p)) {
        const [first, ...names] = p.split("\n");
        head ??= first;
        for (const line of names) lines.set(nameOf(line), line), off.delete(nameOf(line));
      } else if (NOT_WAITING.test(p)) namesIn(p).flatMap(known).forEach((n) => off.add(n));
      else if (WAITING_AGAIN.test(p)) namesIn(p, p.match(WAITING_AGAIN)[1]).flatMap(again).forEach((n) => off.delete(n));
      else if (READY.test(p)) namesIn(p).forEach((n) => gone.delete(n));
      else if (NOT_READY.test(p)) namesIn(p, p.match(NOT_READY)[1]).forEach((n) => gone.add(n));
      else if (SERVER_STATE.test(p)) isState = states.push(p);
      else if (LOADED.test(p)) kept.add(p);
      else if (p.startsWith("This is ambient context")) continue;
      else if (isState) states.push(p);
      else unread(p);
    }
  }
  const waiting = [...lines].filter(([name]) => !off.has(name)).map(([, line]) => line);
  const out = [
    ...(waiting.length ? [[head, ...waiting].join("\n")] : []),
    ...kept,
    ...(gone.size ? [["The following tools are no longer available. Do not call them:", ...gone].join("\n")] : []),
    ...states,
  ];
  return out.length ? out.join("\n\n") : null;
};

// Lists and files stand in the place of the first. What tells how things stand at a moment, as the folder after a command,
// stands where it was told last.
const first = (merge) => ({ isLast: false, merge });
const last = (merge) => ({ isLast: true, merge });
const asTold = (texts) => texts.at(-1);
const MODE = last(asTold);
/** The kinds by the type of their texts in the session file: how several become one, and where that stands. */
export const KINDS = {
  instructions: first((_, { instructions }) => instructions ?? unread("no instructions")),
  session_context: first((_, { context }) => (context === undefined ? unread("no context") : context)),
  skill_listing: first(skills),
  agent_listing_delta: first(agents),
  deferred_tools_delta: first(tools),
  mcp_instructions_delta: first((texts, { toolNames }) => serversNow(texts, toolNames)),
  environment: last(environment),
  date: last((texts) => `Today's date is ${texts.at(-1).match(/\d{4}-\d\d-\d\d/)[0]}.`),
  model: last(asTold),
  remote_session_change: last(asTold),
  total_tokens_reminder: last(asTold),
  auto_mode: MODE,
  auto_mode_exit: MODE,
};

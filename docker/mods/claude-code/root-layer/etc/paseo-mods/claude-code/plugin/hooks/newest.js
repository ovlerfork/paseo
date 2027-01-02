/**
 * What Claude Code has put in a conversation on its own, as it would stand there today: each text once, in its newest
 * version, in the place of the first. Claude Code leaves an old version where it is and adds the new one behind it.
 * A kind in which a text is not understood stays as it is.
 */
import { serversNow } from "./repeats.js";

const paragraphs = (text) => text.split(/\n{2,}/).filter((p) => p.trim() !== "");
const unread = (text) => {
  throw new Error(`not understood: ${text.slice(0, 80)}`);
};
const last = (texts) => texts.at(-1);

/** The environment with the later values. Each is a line, " - Shell: bash", and in an update " - Shell: bash (was zsh)". */
const environment = ([first, ...updates]) => {
  const keyOf = (line) => line.match(/^ - ([A-Z][\w ]*): /)?.[1] ?? line;
  const lines = first.split("\n");
  for (const line of updates.flatMap((text) => text.split("\n").slice(1)).filter((l) => l.trim() !== "")) {
    if (!line.startsWith(" - ")) unread(line);
    const value = line.replace(/ \(was .*\)$/, "");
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
const agents = ([first, ...updates]) => {
  const [head, ...rest] = paragraphs(first);
  const items = itemsOf(head);
  for (const p of updates.flatMap(paragraphs)) {
    if (/^(?:New agent types are now available|Available agent types) /.test(p)) for (const [name, item] of itemsOf(p)) items.set(name, item);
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

// how the texts of a kind open, and how several become one
const KINDS = [
  [/^(?:Codebase and user instructions are shown below|Auto-memory is shown below|Instruction files were re-read )/, (texts, { instructions }) => instructions ?? unread("no instructions")],
  [/^(?:As you answer the user's questions, you can use the following context:|The session context was re-read )/, (texts, { context }) => context],
  [/^(?:Today's date is |The date has changed\. Today's date is now )[\d-]+/, (texts) => `Today's date is ${last(texts).match(/[\d-]{8,}/)[0]}.`],
  [/^You are powered by the model /, last],
  [/^Attribution for git commits and pull requests /, last],
  [/^(?:While (?:auto|bypass permissions) mode is active:|## Exited Auto Mode)/, (texts) => (last(texts).startsWith("## Exited") ? null : last(texts))],
  [/^# Environment(?: update)?\n/, environment],
  [/^The following skills are available for use with the Skill tool:/, skills],
  [/^(?:Available agent types for|New agent types are now available for|The following agent types are no longer available:)/, agents],
  [/^(?:# MCP Server Instructions\n|The following MCP servers have disconnected\.|The following MCP servers are connected again\.)/, (texts, { toolNames }) => serversNow(texts, toolNames)],
  [/^(?:\d+ deferred tools? |The following (?:deferred tools|tools (?:just became|are no longer) available|MCP servers (?:are still connecting|are configured but failed|require authentication)))/, tools],
  // said again and again: only what it says now counts, and it stays where it is
  [/^<total_tokens>/, last, true],
];
/** The kind of a text that is kept once, or -1. */
export const kindOf = (text) => KINDS.findIndex(([opening]) => opening.test(text));

/** For each text what stands in its place: a text, null for none, or undefined where it stays. */
export const newest = (texts, today) => {
  const out = new Map();
  for (const [kind, [, merge, isLastPlace]] of KINDS.entries()) {
    const places = texts.flatMap((text, i) => (kindOf(text) === kind ? [i] : []));
    if (places.length === 0) continue;
    try {
      const text = merge(places.map((i) => texts[i]), today);
      for (const i of places) out.set(i, null);
      out.set(isLastPlace ? places.at(-1) : places[0], text);
    } catch {
      // this kind stays
    }
  }
  return texts.map((_, i) => out.get(i));
};

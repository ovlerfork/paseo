/**
 * Reminders that Claude Code inserts again and again, and that the plugin leaves out or shortens: they tell the model
 * nothing new, or make it work in a way the person did not ask for. What the model was already told is read from the
 * messages its next request is built from, so it holds after a resume, a compaction and /clear. An error, or a context
 * that cannot be read, leaves the text as Claude Code has it.
 */
const TAG = "(?:system-reminder|claude-code-automatic-text|artifact-content-authored-by-others)";
const OPENING = new RegExp(`^(?:<${TAG}[^<>]*>\\s*)+`);
const CLOSING = new RegExp(`(?:\\s*</${TAG}>)+\\s*$`);
export const bare = (text) => text.replace(OPENING, "").replace(CLOSING, "");
// a reminder is a text of its own, or stands at the end of the tool result before it
const LAST_REMINDER = /(?:^|\n\n)<system-reminder>\n((?:(?!<\/?system-reminder>)[\s\S])*)\n<\/system-reminder>\s*$/;
const remindersIn = (text) => {
  const found = [];
  for (let m = text.match(LAST_REMINDER); m; m = text.match(LAST_REMINDER)) {
    found.unshift(bare(m[1]));
    text = text.slice(0, m.index);
  }
  return found;
};
/** The text of a tool result. */
const resultText = ({ content }) => (Array.isArray(content) ? content.map((b) => b.text ?? "").join("\n") : (content ?? ""));
/** The texts Claude Code put in a context on its own, in order, without the tags around them. */
const reminders = (context) =>
  context
    .filter((m) => m.role === "user")
    .flatMap((m) => m.content)
    .flatMap((b) => remindersIn(b.type === "tool_result" ? resultText(b) : (b.text ?? "")));

// --- a slow command ------------------------------------------------------------------------------------
// it asks for short time limits and for commands side by side; other reminders share its type
export const SLOW_COMMAND = "One of your commands was slow";

// --- "The user hasn't heard from you in a while" ---------------------------------------------------------
/** Whether an agent, not the person, gets what this one writes: a subagent, or a Paseo agent that another agent
 * started. Paseo is asked each time: nothing in the agent's environment says it. */
async function hasParent($, agentId) {
  if (agentId !== undefined) return true;
  const id = await $.env.get("PASEO_AGENT_ID");
  if (!id) return false;
  const { exitCode, stdout } = await $.process.run(["paseo", "inspect", id, "--json"]);
  return exitCode === 0 && !!JSON.parse(stdout).ParentAgentId;
}

// --- instructions of an MCP server that connects again ---------------------------------------------------
const SERVERS = /^# MCP Server Instructions\n\n[^\n]*\n\n(?=## )/;
const DISCONNECTED = /(?:^|\n\n)The following MCP servers have disconnected\. Their instructions above no longer apply:\n/;
const AGAIN = "The following MCP servers are connected again. Their instructions above apply again:\n";
const namesIn = (list) => list.split("\n\n", 1)[0].split("\n").filter(Boolean);
/** The instructions as [server, text] pairs, in order. Only a name given counts as a server's heading, as the servers'
 * own texts have headings too; what stands before the first has the name "". */
const byServer = (text, names) => {
  const at = (name) => `\n\n${text}`.indexOf(`\n\n## ${name}\n`);
  const starts = [...names].map((name) => [name, at(name)]).filter(([, i]) => i >= 0).sort((a, b) => a[1] - b[1]);
  if (starts[0]?.[1] !== 0) starts.unshift(["", 0]);
  return starts.map(([name, i], n) => [name, text.slice(i, n + 1 < starts.length ? starts[n + 1][1] - 2 : undefined)]);
};
/** Whether a heading is the name of a server that has one of the tools. */
const isServer = (name, tools) => tools.some((tool) => tool.startsWith(`mcp__${name.replace(/[^\w-]/g, "_")}__`));
/** What the texts of a context say about the servers: [name, instructions] of each, and those that are disconnected.
 * `more` is a text that may have headings of further servers. */
const serversIn = (told, tools, more = "") => {
  const gone = (t) => namesIn(t.split(DISCONNECTED)[1] ?? "");
  const headings = [...told, more].flatMap((t) => [...t.matchAll(/^## (.+)$/gm)].map((m) => m[1]));
  const names = new Set([...told.flatMap(gone), ...headings.filter((name) => isServer(name, tools))]);
  const known = new Map();
  const off = new Set();
  for (const t of told) {
    if (t.startsWith(AGAIN)) namesIn(t.slice(AGAIN.length)).forEach((name) => off.delete(name));
    const from = t.search(/^# MCP Server Instructions\n/m);
    const given = from < 0 ? "" : t.slice(from).split(DISCONNECTED)[0].replace(SERVERS, "");
    for (const [name, part] of given ? byServer(given, names) : []) {
      known.set(name, part);
      off.delete(name);
    }
    gone(t).forEach((name) => off.add(name));
  }
  return { names, known, off };
};
/** One text in place of all that a context has about the servers, or null when none is connected. */
export const serversNow = (told, tools) => {
  const { known, off } = serversIn(told, tools);
  if (known.has("")) throw new Error("instructions of a server without a name");
  const parts = [...known].filter(([name]) => !off.has(name)).map(([, part]) => part.trimEnd());
  const head = told.map((t) => t.slice(Math.max(0, t.search(/^# MCP Server Instructions\n/m))).match(SERVERS)?.[0]).find(Boolean);
  return parts.length ? head + parts.join("\n\n") : null;
};
/** The instructions less those that stand in the context word for word. After a disconnection Claude Code has said that
 * they no longer apply, and a line takes that back. */
const newInstructions = (text, context, tools) => {
  const head = text.match(SERVERS)?.[0];
  if (!head) return text;
  const told = reminders(context).filter((t) => SERVERS.test(t) || DISCONNECTED.test(t) || t.startsWith(AGAIN));
  const { names, known, off } = serversIn(told, tools, text);
  const parts = byServer(text.slice(head.length), names);
  const isKnown = ([name, part]) => name !== "" && known.get(name) === part;
  const again = parts.filter(isKnown).map(([name]) => name);
  const back = again.filter((name) => off.has(name));
  const rest = parts.filter((p) => !isKnown(p)).map(([, part]) => part);
  const out = [];
  if (back.length) out.push(AGAIN + back.join("\n"));
  if (rest.length) out.push(head + rest.join("\n\n"));
  return out.length ? out.join("\n\n") : null;
};

// --- the folder the model has just gone to -----------------------------------------------------------------
const FOLDER_ONLY = /^# Environment update\n - Primary working directory: ([^\n]+) \(was ([^\n]+)\)\s*$/;
const STASH_NOTE = /^ - The git stash stack is shared [^\n]*$/m;
// Claude Code's own line at the end of a result
const RESET = /(?:^|\n)Shell cwd was reset to ([^\n]+)\s*$/;
// a name set to plain words, or a cd, that is followed by another command: nothing decides whether it runs, and an error
// of the cd is in the result
const WORD = `"[^"\\\\\`]*"|'[^']*'|[^\\s;&|()<>"'\\\\\`*?[\\]]+`;
const FIRST_STEPS = new RegExp(`\\s*(?:(?:export[ \\t]+)?([A-Za-z_]\\w*)=(${WORD})?|cd(?:[ \\t]+(${WORD}))?)[ \\t]*(?:;(?!;)|&&|\\n|$)`, "y");
// a command that fails or goes on in the background leaves the shell where it was, and its result shows it; one that ends
// the shell itself does too, and nothing shows it
const IN_DOUBT = /\b(?:cd|pushd|popd|exit|exec|logout)\b/;
/** Where a path leads from a folder, symbolic links not followed. */
const resolve = (folder, path) => {
  const out = [];
  for (const part of (path.startsWith("/") ? path : `${folder}/${path}`).split("/")) {
    if (part === "..") out.pop();
    else if (part !== "" && part !== ".") out.push(part);
  }
  return `/${out.join("/")}`;
};
/** The folder a command leaves the shell in, or null when its words leave any doubt. Only a cd that the command starts
 * with counts, after names it sets at most. With a word further on that changes the folder or ends the shell, the
 * outcome is open: that one can stand behind a condition, in a loop, a function or a subshell, or fail unseen. */
const folderAfter = (command, folder, home) => {
  const set = new Map([["HOME", home]]);
  const value = (word = "") =>
    word.startsWith("'") ? word.slice(1, -1) : word.replace(/^"|"$/g, "").replace(/\$(?:(\w+)|\{(\w+)\})/g, (all, a, b) => set.get(a ?? b) ?? all);
  let at = folder;
  let end = 0;
  FIRST_STEPS.lastIndex = 0;
  for (let step = FIRST_STEPS.exec(command); step; step = end < command.length ? FIRST_STEPS.exec(command) : null) {
    end = FIRST_STEPS.lastIndex;
    if (step[1]) {
      set.set(step[1], value(step[2]));
      continue;
    }
    const path = value(step[3] ?? "~").replace(/^~(?=\/|$)/, () => home);
    // a name the command does not set, or a folder in doubt before a path from there
    at = path.includes("$") || (at === null && !path.startsWith("/")) ? null : resolve(at, path);
  }
  return IN_DOUBT.test(command.slice(end)) ? null : at;
};
/** Whether the model's last calls, or their results, say for certain that the shell is now in `folder`. */
const isToldFolder = (context, folder, before, home) => {
  const last = context.findLastIndex((m) => m.role === "assistant");
  const calls = context[last]?.content.filter((b) => b.type === "tool_use" && b.name === "Bash") ?? [];
  const results = new Map(context.slice(last + 1).flatMap((m) => m.content).filter((b) => b.type === "tool_result").map((b) => [b.tool_use_id, resultText(b)]));
  let at = before;
  for (const { id, input } of calls) {
    const reset = results.get(id)?.match(RESET)?.[1];
    at = reset ?? (input.run_in_background ? null : folderAfter(input.command, at, home));
  }
  return calls.length > 0 && at === folder;
};

// --- the context -------------------------------------------------------------------------------------------
// A compaction asks for the reminders of the new context while the old one can still be read: by loop, the first
// message of the context that is being replaced
const replacedContext = new Map();
const firstOf = (context) => JSON.stringify(context[0]);
async function contextOf($, agentId) {
  const context = await $.session.messages(agentId === undefined ? { as: "api" } : { as: "api", agentId });
  if (!Array.isArray(context) || context.length === 0) return [];
  if (replacedContext.get(agentId) === firstOf(context)) return [];
  replacedContext.delete(agentId);
  return context;
}
/** Called when a compaction has made its summary. */
export async function contextReplaced($, agentId) {
  const context = await $.session.messages(agentId === undefined ? { as: "api" } : { as: "api", agentId });
  if (Array.isArray(context) && context.length > 0) replacedContext.set(agentId, firstOf(context));
}

/** The text of an attachment less what need not be said, or null to leave it out. */
export async function withoutRepeats($, type, text, agentId) {
  switch (type) {
    case "critical_system_reminder":
      return bare(text).startsWith(SLOW_COMMAND) ? null : text;
    case "silent_turn_reminder":
      return (await hasParent($, agentId)) ? null : text;
    case "mcp_instructions_delta":
      return SERVERS.test(text) ? newInstructions(text, await contextOf($, agentId), (await $.tool.list()).map((t) => t.name)) : text;
    case "environment": {
      const moved = text.match(FOLDER_ONLY);
      if (moved) return isToldFolder(await contextOf($, agentId), moved[1], moved[2], (await $.env.get("HOME")) ?? "~") ? null : text;
      const note = text.startsWith("# Environment update\n") && text.match(STASH_NOTE)?.[0];
      if (!note || !reminders(await contextOf($, agentId)).some((t) => t.split("\n").includes(note))) return text;
      return text.replace(`${note}\n`, "").replace(`\n${note}`, "");
    }
    default:
      return text;
  }
}

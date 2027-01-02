/**
 * Marks the text Claude Code adds to the user turn on its own (reminders, mentioned files, command output,
 * tool denials, approval requests and hook errors, a compaction summary, skill and command prompts), so the
 * model can tell it from what the person typed. The person's prompts, typed slash commands, the arguments typed
 * after a skill or command, the reason typed when rejecting a tool call, and the command or hook output Claude
 * Code quotes in a tool result stay unmarked. A hook that throws is skipped by Claude Code, so
 * a failure leaves text unmarked, never a broken session.
 * It also leaves out, or corrects, the sections, context blocks and texts of Claude Code's own that removed.js
 * lists, and leaves out the reminders that repeats.js finds to say nothing new. clearing.js has old tool results left
 * out after a long pause.
 * @type {import('claude-code').Register}
 */
import { PART, SENTENCE, START, WHOLE } from "./notices.js";
import { sendCleared } from "./clearing.js";
import { beginRefresh, endRefresh, isRefreshing, noteBackground, noteToday, onlyChanged, readAgain, refreshed, watchPause } from "./refresh.js";
import { contextReplaced, withoutRepeats } from "./repeats.js";
import {
  ASK_REPLACED,
  COMMIT_TEXTS,
  CONTEXT,
  NO_READ_NEEDED,
  ON_DEMAND,
  REPLACED,
  REPLACED_NO_READ_NEEDED,
  SECTIONS,
  SHORTENED,
  TEXTS,
} from "./removed.js";

const OPEN = '<claude-code-automatic-text note="generated automatically by Claude Code, not typed by the user">\n';
const CLOSE = "\n</claude-code-automatic-text>";
// a text that has been through this plugin, with the tags Claude Code puts around it
const ALREADY_SENT = /^(?:<system-reminder>\s*|<artifact-content-authored-by-others\/>\s*)*<claude-code-automatic-text note="generated automatically by Claude Code, not typed by the user">\n/;
const wrap = (t) => (typeof t === "string" && t.trim() !== "" && !t.startsWith(OPEN) ? OPEN + t + CLOSE : t);

// senders whose prompt is the person's own words; stream-json input arrives as "unclassified"
const PERSON = new Set(["composer", "sdk", "bridge", "unclassified"]);
const isPerson = (o) => !!o && (PERSON.has(o.kind) || (o.kind === "plugin" && o.asUser === true));
// a slash command as the person typed it, as Claude Code records it
const TYPED_COMMAND = /^\s*<command-(name|message)>/;
// text Claude Code puts in a tool result in place of, or in front of, the tool's output
const ENGINE_RESULT = [
  /^Permission to use \S+ has been denied/,
  /^Claude requested permissions to (?:use|write to) /,
  /^Hook PreToolUse:\S+ asked for confirmation for this tool/,
  /^The canUseTool callback returned an invalid permission result\./,
  /^Auto mode is unavailable: its safety check does not run for this session/,
  /^This \S+ command contains multiple operations/,
  /^The user doesn't want to /,
  // a subagent's tool call rejected in the permission dialog without a reason
  /^Permission for this tool use was denied\. The tool use was rejected /,
  /^\[Request interrupted/,
  /^\[Tool result left out:/,
  /^\[This call's result was here/,
  /^\[Tool call went to the user's app/,
  // a shell command or redirection that touches a path, the command's name included; the list of working
  // directories may be cut short ("…, and 5 more")
  /^(?:\S+ in|Output redirection to) '[^\n]*' needs approval\. The path is (?:inside the working directories for this session \('[^\n]*\), and Claude Code asks before a shell command creates, changes or removes files there|outside the working directories for this session \('[^\n]*\)\. Allowing runs the command as written)\.$/,
  /^(?:\S+ in|Output redirection to|Input redirection from) '[^\n]*' was blocked\. For security, Claude Code may only [^\n]* the allowed working directories for this session: '[^\n]*\.$/,
];
// Claude Code's own reason for not allowing a call, by the call's id: a refusal sends it as the whole result
const refusalReason = new Map();
// refusals that reach the model without that reason, on a failed call only: a tool's output can start the same.
// Each is anchored on how Claude Code opens one family of them, not on one notice
const FAILED_RESULT = [
  /^<tool_use_error>File is in a directory that is denied by your permission settings\./,
  // with why the tool is not there; a name that is only unknown has nothing after it
  /^<tool_use_error>Error: No such tool available: [\w-]+\. /,
  /^Agent type '[^'\n]*' has been denied by permission rule /,
  /^Permission for this (?:action (?:was denied by the Claude Code auto mode classifier\.|has been denied\.|was not settled: auto mode )|command was denied by a built-in Claude Code safety check)/,
  /^Permission for this tool use was denied(?:: it requires interactive approval|\. It requires approval, and this session has no approval surface)/,
  // any tool, an MCP server's included, held back for an approval or a safety check
  /^[\w-]+ (?:was not run(?:: (?:auto mode|it needs the user's approval, which this session)|\. The check runs on the server)|did not run\. This agent needs a person's approval )/,
  /^This (?:(?:tool|memory|Bash) )?call (?:did not run|didn't run|has not run|was not run|was denied and did not run)(?: yet)?[.:,]/,
  // the safety check and auto mode
  /^(?:This action (?:needs a person's approval, because |hasn't run, because (?:the automatic safety check |earlier actions were blocked ))|Claude(?:'s| Code's) automatic safety check (?:flagged|couldn't review) this action|Auto mode (?:classifier transcript exceeded|does not run code |cannot check code |cannot review this prompt|could not check this prompt)|This command (?:did not|didn't) run\. (?:It may reach the network|Its permission check|Its shell ended))/,
  /^(?:<tool_use_error>)?(?:A hook|PreToolUse hook for \S+|The permission handler) returned updatedInput /,
  /^(?:A |[^\n<]{0,40}\()?PreToolUse hook(?: [^\n]{0,60})? deferred this call[,;.]/,
  // a PreToolUse hook that could not check the call
  /^(?:PreToolUse hook (?:did not respond before its timeout|failed with an unexpected error\.|requires confirmation for this call)|The SDK host reconnected before its PreToolUse hook answered, |The app that runs this session closed its connection, so its PreToolUse hook |Blocked: (?:this call(?:'s input can't be written| was not run, because the hook)|Claude Code could not work out which hooks apply))/,
  // the sandbox or the shell's folder: the opening is common, so the sentence must also say the command did not run
  /^(?:Couldn't start the sandbox|Sandbox failed to initialize|The sandbox (?:could not (?:create a folder that it must protect|check that Claude Code's)|couldn't start|produced no confinement)|This call must run inside a fully confining sandbox|Claude Code (?:could not|must record)|Working directory (?:\(|"[^"\n]*" (?:no longer exists|could not be examined))|The folder "[^"\n]*" was |"[^"\n]*" is (?:gone|the directory)|cwd=")[^\n]*(?:command was not (?:run|started)|so it was not run|did not run it|this command didn't run|Refusing to run there)/,
];
// a tool that was not run or started, or whose permission check broke: the name, then what happened to it
const TOOL_NOT_RUN =
  /^(?:The )?([\w-]+)(?: "[^"\n]*"| '[^'\n]*')?(?: call)? (?:(?:was not|did not|didn't) (?:(?:run|started)(?: yet| again)?(?:[.:,]| and this turn )|reviewed and did not run:)|was (?:held\.|refused(?:: its approval | and nothing moved| after its check ))|refused its input: |permission check (?:needs a (?:config or temp path|working directory)[;,]|did not finish, so the call |crashed;|failed (?:because of a fault in Claude Code|and its fail-closed posture)))/;
// the first word can be any word ("Migration did not run: …"), so it has to be a tool's name: the called tool's own, an
// MCP server's tool, or a tool of Claude Code's that the call may have gone through
const TOOL_NAME =
  /^(?:mcp__[\w-]+|Agent|Artifact|AskUserQuestion|Bash|Cron(?:Create|Delete|List)|Edit|(?:Enter|Exit)(?:PlanMode|Worktree)|Glob|Grep|LSP|(?:List|Read)Mcp\w+|Monitor|NotebookEdit|PowerShell|PushNotification|REPL|Read|RemoteTrigger|Run(?:Bash|Monitor)Command|ScheduleWakeup|Send(?:File|Message|UserFile)|Skill|Task(?:Create|Get|List|Output|Stop|Update)|TodoWrite|ToolSearch|WebFetch|WebSearch|Workflow|Write)$/;
const isToolNotRun = (t, tool) => {
  const name = t.match(TOOL_NOT_RUN)?.[1];
  return name !== undefined && (name === tool || TOOL_NAME.test(name));
};
// the notices of notices.js, `<…>` turned into any text
const GAP = "<…>";
const escape = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const literal = (s) => s.split(GAP).map(escape).join(".*?");
// what may stand in front of a notice that starts the text
const OPENINGS = ["", "<tool_use_error>", "<tool_use_error>Error: "];
const TEXT_START = "^(?:<tool_use_error>(?:Error: )?)?";
// a sentence starts at the start of the text or after the end of another; one right after an opening quotation mark is a
// quote and does not count, a later one inside the same quotation marks does
const SENTENCE_START = "(?:^(?:<tool_use_error>(?:Error: )?)?|[.:;)\\]!?—…\"'”’`] )";
const byGap = (texts) => ({ plain: texts.filter((s) => !s.includes(GAP)), gapped: texts.filter((s) => s.includes(GAP)) });
const AT_START = byGap(START);
const AT_SENTENCE = byGap(SENTENCE);
const ANYWHERE = byGap(PART);
// the literal parts are looked up first and an expression is built only when all are there: thousands of expressions
// built at load would cost every session memory
const matches = (line, s, before) => new RegExp(before + literal(s)).test(line);
const gapMatches = (line, s, before) => s.split(GAP).every((p) => line.includes(p)) && matches(line, s, before);
const hasNotice = (line, { plain, gapped }, before) =>
  plain.some((s) => line.includes(s) && matches(line, s, before)) || gapped.some((s) => gapMatches(line, s, before));
/** Whether the line starts with one of the texts; one without a gap needs no expression for that. */
const startsWithNotice = (line, { plain, gapped }) =>
  OPENINGS.some((o) => line.startsWith(o) && plain.some((s) => line.startsWith(s, o.length))) ||
  gapped.some((s) => gapMatches(line, s, TEXT_START));
const firstLine = (t) => t.split("\n", 1)[0];
/** Whether a failed call's text is a notice. A command's own output follows "Exit code"; a notice on a later line is
 * one that something else quotes. */
const isNotice = (t) => {
  if (t.startsWith("Exit code ")) return false;
  const line = firstLine(t);
  return WHOLE.includes(t) || startsWithNotice(line, AT_START) || hasNotice(line, AT_SENTENCE, SENTENCE_START) || hasNotice(line, ANYWHERE, "");
};
// tools whose successful result is someone else's text, which may open with a notice it quotes
const QUOTING_TOOL =
  /^(?:mcp__.*|unknown|Bash|PowerShell|Monitor|RunMonitorCommand|Read|Grep|Glob|LSP|WebFetch|WebSearch|Agent|Task|TaskOutput|Workflow|REPL|ToolSearch|ReadMcpResource.*|ListMcpResources.*)$/;
/** Whether a successful call's text is a notice: some tools report a refusal that way, SendMessage as JSON. */
const isNoticeInSuccess = (t, tool) => {
  if (!tool || QUOTING_TOOL.test(tool)) return false;
  if (tool === "SendMessage" && t.startsWith('{"success":false,')) {
    try {
      const { message } = JSON.parse(t);
      return typeof message === "string" && isNotice(message);
    } catch {
      return false;
    }
  }
  const line = firstLine(t);
  return WHOLE.includes(t) || startsWithNotice(line, AT_START) || startsWithNotice(line, AT_SENTENCE);
};
// Claude Code pins this header in front of a compaction summary and adds it again when the row does not
// start with it, so it stays as it is and only the summary after it is marked
const COMPACT_HEAD = "This session is being continued from a previous conversation";
const SUMMARY_START = "\nSummary:\n";

// --- arguments typed after a skill or custom command ---------------------------------------------------
// command.run carries the arguments as typed, skill.prompt the text with them already filled in. The
// skill's own file tells where the filler put a value; those places stay unmarked when the value is one
// the person typed. Anything that does not line up leaves the whole text marked.
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/;
// what the filler replaces: $ARGUMENTS, $ARGUMENTS[0], $0, ${NAME}, $name
const PLACEHOLDER = /\$(?:ARGUMENTS(?:\[\d+\])?|\d+|\{\w+\}|[A-Za-z_]\w*)/g;
const ARGS_PLACEHOLDER = /\$(?:ARGUMENTS|\d)/;
const SKILL_HEAD = /^Base directory for this skill: [^\n]*\n\n/;
const FALLBACK = "ARGUMENTS: ";

const typedValue = (args) => {
  const words = args.split(/\s+/).filter(Boolean);
  return (v) => v.trim() !== "" && (v === args || words.includes(v) || args.includes(`"${v}"`) || args.includes(`'${v}'`));
};

/** Places of typed values in `text` as [start, end] pairs, or null when the file does not line up with it. */
const typedSpans = (file, text, args) => {
  const body = file.replace(FRONTMATTER, "");
  if (!ARGS_PLACEHOLDER.test(body)) {
    // no placeholder: Claude Code appends "ARGUMENTS: <args>" after the text
    const at = text.lastIndexOf(FALLBACK + args);
    if (at < 0 || text.slice(at + FALLBACK.length + args.length).trim() !== "") return null;
    return [[at + FALLBACK.length, at + FALLBACK.length + args.length]];
  }
  const literals = body.split(PLACEHOLDER);
  const n = literals.length - 1; // placeholders between the literals
  const isTyped = typedValue(args);
  const start = text.match(SKILL_HEAD)?.[0].length ?? 0;
  const spans = [];
  // line the literals up from the end of the text, where the file's text ends
  let end = text.trimEnd().length;
  const last = literals[n].trimEnd();
  if (!text.slice(0, end).endsWith(last)) return null;
  end -= last.length;
  for (let i = n - 1; i >= 0; i--) {
    const lit = i === 0 ? literals[0].trimStart() : literals[i];
    let from;
    if (lit !== "") {
      from = text.lastIndexOf(lit, end - lit.length);
      if (from < start) return null;
    } else if (i === 0) {
      from = start;
    } else {
      return null; // two placeholders next to each other: where one ends is not known
    }
    const valueStart = from + lit.length;
    if (isTyped(text.slice(valueStart, end))) spans.unshift([valueStart, end]);
    end = from;
  }
  return spans.length ? spans : null;
};

/** The text as blocks: Claude Code's parts marked, typed values plain; whitespace stays with a typed value. */
const splitBlocks = (text, spans) => {
  const parts = [];
  const add = (typed, t) => {
    if (t === "") return;
    if (!typed && t.trim() === "") typed = true; // a block of only whitespace is refused by the API
    const prev = parts.at(-1);
    if (prev && prev.typed === typed) prev.text += t;
    else parts.push({ typed, text: t });
  };
  let at = 0;
  for (const [s, e] of spans) {
    add(false, text.slice(at, s));
    add(true, text.slice(s, e));
    at = e;
  }
  add(false, text.slice(at));
  return parts.map((p) => ({ type: "text", text: p.typed ? p.text : wrap(p.text) }));
};

let typedCommand = null; // the slash command running now, as typed
const typedSkillText = new Map(); // a typed skill's filled-in text -> its blocks

const markText = (b) => {
  const blocks = typedSkillText.get(b.text);
  if (blocks) {
    typedSkillText.delete(b.text);
    return blocks.map((x) => ({ ...b, ...x }));
  }
  return [{ ...b, text: wrap(b.text) }];
};
const wrapTexts = (content, keep = () => false) =>
  content.flatMap((b) => (b && b.type === "text" && !keep(b.text) ? markText(b) : [b]));
// a rejected tool call the person explained: the line up to "the user said:" is Claude Code's, what follows
// is the reason the person typed
const REJECTION_LEAD = /^(?:The user doesn't want to proceed with this tool use\.|Permission for this tool use was denied\.)[^\n]*[Tt]he user said:\n/;
// a deny rule matched the agent's command, which Claude Code quotes as it was written, newlines and all: it
// ends at the last " has been denied." (the command may hold the phrase itself)
const DENIED_COMMAND = /^(Permission to use \S+ with command )([\s\S]*)( has been denied\.(?: An? \w+ deny rule from [^\n]*)?)$/;
// a PreToolUse hook stopped the call: after this lead comes the hook's reason, or "[<hook command>]: " and
// what the hook wrote to stderr; the hook's text is not Claude Code's, its stand-ins for none are
const HOOK_ERROR = /^PreToolUse:\S+ hook error: /;
const HOOK_LABEL = /^\[(?:[^[\]]|\[[^[\]]*\])*\]: /;
const HOOK_NO_TEXT = new Set(["Blocked by hook", "No stderr output"]);
/** A tool result's text as the texts of its blocks: Claude Code's text marked, a typed reason, the agent's
 * command and a hook's text as sent. A blank part stays with the marked part: a block of only whitespace is
 * refused by the API. */
const markResult = (t, { is_error: failed, tool_use_id: id }, tool) => {
  const lead = t.match(REJECTION_LEAD)?.[0];
  if (lead && t.slice(lead.length).trim() !== "") return [wrap(lead), t.slice(lead.length)];
  const denied = t.match(DENIED_COMMAND);
  if (denied) return denied[2].trim() === "" ? [wrap(t)] : [wrap(denied[1]), denied[2], wrap(denied[3])];
  const hook = t.match(HOOK_ERROR)?.[0];
  if (hook) {
    const label = t.slice(hook.length).match(HOOK_LABEL)?.[0] ?? "";
    const hookText = t.slice(hook.length + label.length);
    return hookText.trim() === "" || HOOK_NO_TEXT.has(hookText) ? [wrap(t)] : [wrap(hook + label), hookText];
  }
  const engine =
    ENGINE_RESULT.some((r) => r.test(t)) ||
    (failed ? t === refusalReason.get(id) || FAILED_RESULT.some((r) => r.test(t)) || isToolNotRun(t, tool) || isNotice(t) : isNoticeInSuccess(t, tool));
  return [engine ? wrap(t) : t];
};
const wrapResult = (b, tool) => {
  if (!b || b.type !== "tool_result") return b;
  if (typeof b.content === "string") {
    const parts = markResult(b.content, b, tool);
    return { ...b, content: parts.length === 1 ? parts[0] : parts.map((text) => ({ type: "text", text })) };
  }
  if (Array.isArray(b.content)) {
    return { ...b, content: b.content.flatMap((x) => (x?.type === "text" ? markResult(x.text, b, tool).map((text) => ({ ...x, text })) : [x])) };
  }
  return b;
};
const markSummary = (s) => {
  const at = s.startsWith(COMPACT_HEAD) ? s.indexOf(SUMMARY_START) : -1;
  return at < 0 ? wrap(s) : s.slice(0, at + 1) + wrap(s.slice(at + 1));
};

// a text that has the new words already keeps them, also where the old ones are part of them
const replaced = (text, pairs) => pairs.reduce((t, [from, to]) => t.split(to).map((part) => part.split(from).join(to)).join(to), text);
const without = (text, removed) => [` ${removed}`, `${removed} `, removed].reduce((t, r) => t.split(r).join(""), text);
/** Claude Code's text less the texts of removed.js, or in their words. */
const corrected = (text) => replaced(TEXTS.reduce(without, text), REPLACED);
const shortened = (text) => text.replace(/^- .*/gm, (line) => SHORTENED.find(([start]) => line.startsWith(start))?.[1] ?? line);
// attachments with texts of removed.js in them; the others can quote a file or a person
const LISTS = new Set(["skill_listing", "agent_listing_delta"]);
const CORRECTED_ATTACHMENT = new Set([...LISTS, "mcp_instructions_delta"]);
const correctedAttachment = ({ type, text }) => {
  if (!CORRECTED_ATTACHMENT.has(type)) return text;
  return LISTS.has(type) ? shortened(corrected(text)) : corrected(text);
};

let askDenied;
/** Whether the settings deny the AskUserQuestion tool: Claude Code's texts go on naming it. */
const isAskDenied = ($) =>
  (askDenied ??= $.settings.read({ key: "permissions" }).then(
    (p) => p?.deny?.includes("AskUserQuestion") ?? false,
    () => false,
  ));

export const register = (on) => {
  on("session.start", async ($, e, next) => {
    const r = await next(e);
    await beginRefresh($).catch(() => {});
    return r;
  });
  on("classic.Stop", ($, e, next) => {
    noteBackground(e.background_tasks);
    return next(e);
  });
  on("session.state", async ($, e, next) => {
    watchPause($, e.status);
    return next(e);
  });
  on("prompt.section", async ($, e, next) => {
    const r = await next(e);
    const now = isRefreshing() ? { ...r, breakPromptCache: true } : r;
    if (SECTIONS.includes(e.name)) return { ...now, text: null };
    return typeof r.text === "string" ? { ...now, text: corrected(r.text) } : now;
  });
  // the opening part of the system prompt (# Harness) has no section of its own
  on("prompt.compose", async ($, e, next) => {
    const r = await next(e);
    const sections = r.sections.map((s) => ({ ...s, text: corrected(s.text) }));
    // the tools of this request: without ToolSearch nothing waits behind it
    const waiting = Object.keys(ON_DEMAND).filter((name) => e.tools.includes(name));
    if (!e.tools.includes("ToolSearch") || waiting.length === 0) return { ...r, sections };
    const text = `More tools, loaded with ToolSearch before the first use: ${waiting.map((name) => `${name} (${ON_DEMAND[name]})`).join("; ")}.`;
    return { ...r, sections: [...sections, { id: "on-demand-tools", text, scope: "session" }] };
  });
  on("prompt.context", async ($, e, next) => {
    const files = isRefreshing() && e.instructionFiles && (await readAgain($, e.instructionFiles).catch(() => undefined));
    const r = await next(files ? { ...e, instructionFiles: files } : e);
    const blocks = r.blocks.filter((b) => !CONTEXT.includes(b.name));
    noteToday(blocks, files || e.instructionFiles);
    return { ...r, blocks };
  });
  on("tool.describe", async ($, e, next) => {
    const r = {
      ...(await next(e)),
      ...(Object.hasOwn(ON_DEMAND, e.tool) && { isDeferred: true }),
      ...(isRefreshing() && { breakPromptCache: true }),
    };
    let description = corrected(r.description);
    if (e.tool === "Bash" && (await $.env.get("CLAUDE_CODE_COMMIT_UNASKED"))) description = COMMIT_TEXTS.reduce(without, description);
    if (description.includes("AskUserQuestion") && (await isAskDenied($))) description = replaced(description, ASK_REPLACED);
    const older = replaced(description, REPLACED_NO_READ_NEEDED);
    // Claude Code writes a description once, for the main session's model; subagents get the same
    if (older === description || !NO_READ_NEEDED.test(await $.session.model())) return { ...r, description };
    return { ...r, description: older };
  });
  on("command.run", async ($, e, next) => {
    typedCommand = isPerson(e.origin) ? e : null;
    try {
      return await next(e);
    } finally {
      typedCommand = null;
    }
  });
  on("skill.prompt", async ($, e, next) => {
    const filled = await next(e);
    let r = e.skill === "workflow-authoring" ? { ...filled, text: corrected(filled.text) } : filled;
    const cmd = typedCommand;
    // not where the person's own arguments, which the text repeats, name the tool
    if (e.source === "built-in" && r?.text?.includes("AskUserQuestion") && !cmd?.args.includes("AskUserQuestion") && (await isAskDenied($)))
      r = { ...r, text: replaced(r.text, ASK_REPLACED) };
    if (cmd && cmd.command === e.skill && cmd.args.trim() !== "" && e.path && typeof r?.text === "string") {
      try {
        const spans = typedSpans(await $.fs.read(e.path), r.text, cmd.args);
        if (spans) typedSkillText.set(r.text, splitBlocks(r.text, spans));
      } catch {
        // the file could not be read: the whole text stays marked
      }
    }
    return r;
  });
  on("tool.check", async ($, e, next) => {
    const r = await next(e);
    // a hook's or another plugin's reason is not Claude Code's; when a setting's own check asked too, the reason
    // is that check's
    const own = !r.plugin && (!r.hook || r.setting);
    if (e.tool_use_id && r.decision !== "allow" && r.reason && own) refusalReason.set(e.tool_use_id, r.reason);
    return r;
  });
  on("session.compact", async ($, e, next) => {
    const r = await next(e);
    // a compaction made ahead of time replaces nothing yet
    if (e.trigger !== "precompute" && !r.skip) await contextReplaced($, e.agentId).catch(() => {});
    return r;
  });
  on("prompt.attachment", async ($, e, next) => {
    // a message the person typed while a turn ran: a rewrite would move it out of the user turn
    if (e.type === "queued_command") return next(e);
    if (e.agentId === undefined && isRefreshing()) {
      const now = await refreshed($, e.type, e.text).catch(() => undefined);
      if (now === null) return { text: null };
      if (now !== undefined) return next({ ...e, text: wrap(correctedAttachment({ type: e.type, text: now })) });
    }
    // Claude Code asks again about a text already sent when it resumes a session under another version of this plugin. The
    // model keeps its earlier thinking only while everything before it stays as it was sent.
    if (ALREADY_SENT.test(e.text)) return next(e);
    if (e.agentId === undefined) {
      const changed = await onlyChanged($, e.type, e.text).catch(() => undefined);
      if (changed === null) return { text: null };
      if (changed !== undefined) return next({ ...e, text: wrap(changed) });
    }
    const plan = e.type.startsWith("plan_mode") && (await isAskDenied($));
    const whole = plan ? replaced(e.text, ASK_REPLACED) : correctedAttachment(e);
    const text = await withoutRepeats($, e.type, whole, e.agentId).catch(() => whole);
    return text === null ? { text } : next({ ...e, text: wrap(text) });
  });
  on("http.fetch", async ($, e, next) => {
    const r = await sendCleared($, e, next);
    endRefresh(e);
    return r;
  });
  on("session.append", ($, e, next) => {
    const m = e.message;
    if (m.role !== "user") return next(e);
    // a compaction summary may arrive with its content as a plain string
    if (typeof m.content === "string") {
      if (e.door !== "compaction") return next(e);
      return next({ ...e, message: { ...m, content: markSummary(m.content) } });
    }
    if (e.door === "compaction" && Array.isArray(m.content) && m.content.some((b) => b?.type === "text" && b.text.startsWith(COMPACT_HEAD))) {
      const content = m.content.map((b) => (b?.type === "text" ? { ...b, text: markSummary(b.text) } : b));
      return next({ ...e, message: { ...m, content } });
    }
    if (!Array.isArray(m.content)) return next(e);
    // the person's message delivered into a running turn: Claude Code frames it; a rewrite moves it out of the user turn
    if (m.name === "queued_command" && (isPerson(e.origin) || e.origin?.kind === "engine")) return next(e);
    let content;
    switch (e.door) {
      case "prompt":
        if (isPerson(e.origin) && m.isMeta !== true) return next(e);
        content = wrapTexts(m.content);
        break;
      case "command":
        content = wrapTexts(m.content, (t) => TYPED_COMMAND.test(t) && m.isMeta !== true);
        break;
      case "tool-result":
        content = m.content.map((b) => wrapResult(b, e.origin?.tool));
        for (const b of m.content) if (b?.type === "tool_result") refusalReason.delete(b.tool_use_id);
        content = wrapTexts(content, () => true);
        break;
      case "attachment": // already marked at prompt.attachment
      case "response":
      case "notice":
      case "queue":
        return next(e);
      default: // hook-context, delivery, note, compaction, tool-message
        content = wrapTexts(m.content);
    }
    return next({ ...e, message: { ...m, content } });
  });
};

/**
 * What Claude Code does not send to the model, or sends corrected. SECTIONS are whole sections of its system prompt, by
 * the program's own name. TEXTS are cut out of other sections, tool descriptions, skills, the skill list and MCP
 * servers' instructions, word for word and with one space next to them. REPLACED are texts sent in other words. CONTEXT
 * are whole blocks of the context Claude Code puts in front of the first message, by the program's own name. SHORTENED
 * are lines of the skill and agent lists sent in fewer words. ON_DEMAND are tools whose description and parameters are
 * sent only after the model looks them up with ToolSearch; until then it sees the name and the words given here. To send one as Claude Code has
 * it, delete its entry. marking_check.py searches the requests for words of each; change its
 * lists with these.
 */
// userEmail: the account's email address
export const CONTEXT = ["userEmail"];

// tools that most sessions never call, and whose parameters no hook can shorten, with what each is for. Claude Code
// itself names them only from the second request on. ScheduleWakeup is not one: /loop sets no fallback wake-up without it
export const ON_DEMAND = {
  ListAgents: "which agents and other sessions are running",
  ReportFindings: "report the findings of a code review",
  Workflow: "run a script that directs many agents, when the user asks for a workflow",
};

// [how the line starts, the whole line sent]: the start also tells Claude Code's skill from a project's of the same name
export const SHORTENED = [
  [
    "- code-review: Review the current diff, ",
    "- code-review: Review the current diff, or a PR number, branch or path, for bugs. Arguments: the effort level first (low|medium|high|xhigh|max), then the target; --comment posts the findings on the PR, --fix applies them, --max-findings <n>|all, --stack for a stack of branches. A level above xhigh only when the user, or instructions such as CLAUDE.md or a skill, ask for it.",
  ],
  [
    "- update-config: Use this skill to configure the Claude Code harness ",
    '- update-config: Change Claude Code\'s settings.json: permissions, auto mode, env vars, hooks and hook troubleshooting. "Whenever X, do Y" needs a hook there; memory cannot do it.',
  ],
  [
    "- plugin-authoring: Make a mod: ",
    "- plugin-authoring: Make, change or debug a mod of Claude Code: theme, panel, status line, toast, slash command, hook on tool calls.",
  ],
  [
    "- paseo-plugin: Build and manage trusted Paseo plugins.",
    "- paseo-plugin: Create, change, install, remove, publish or troubleshoot a Paseo plugin, or anything a plugin adds to Paseo.",
  ],
  [
    "- watermarks-remover:clean-user-facing-text: Clean and finalize ",
    "- watermarks-remover:clean-user-facing-text: Clean prose for readers: audit invisible Unicode and rewrite, keeping facts and voice. Use when the user asks to clean, humanize, polish or finalize a text, or a project rule requires it. Not for code.",
  ],
  [
    "- watermarks-remover:remove-ai-marks: Remove multi-vendor AI provenance marks",
    "- watermarks-remover:remove-ai-marks: Remove AI provenance marks (invisible Unicode, text watermarks, C2PA/EXIF/XMP metadata) from text, images and documents, when the user asks for it.",
  ],
  [
    "- claude-code-guide: Use this agent when the user asks questions ",
    "- claude-code-guide: Answers questions about Claude Code, the Claude Agent SDK, the Claude API, Claude in Slack and Claude's GitHub code review. Continue one that is running or just finished with SendMessage instead of starting another. (Tools: Bash, Read, WebFetch, WebSearch)",
  ],
];

export const SECTIONS = [
  "llm_rnd_capabilities",
  "original_works",
  "original_games", // the older wording of original_works
  "model_guidance",
  "pronouns",
  "fable_identity",
  "opus5_reduced_delegation",
];

export const TEXTS = [
  // the Agent tool's description: against starting agents
  "A fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. Its mistakes come back in the same confident register as its findings, and an agent handed your hypothesis tends to return it confirmed. Several at once spend tokens in a burst the user didn't ask for. Weigh those tokens against the accuracy they buy: the user pays for agents you did not need, and pays again for work you redo because you skipped one.\n\n",
  "Do the work yourself when it is a handful of tool calls or a lookup whose target you already know; don't delegate a check you could run inline.",
  "When in doubt, don't spawn.",

  // lower effort on the model's own judgment: the Agent tool's description with the server's switch tengu_snappy_pelican
  // on, then the workflow-authoring skill
  'Several at once is also where `effort: "lower"` pays: if you have decomposed to independent lookups, run each one step cheaper.',
  '\n- When you fan work out in parallel, give each independent lookup `effort: "lower"` — that is where the step cheaper pays most. More generally, pass `"lower"` for any mechanical, self-checking brief (find-and-report, grep across named files, a pattern you spelled out); pass `"higher"` for a well-specified piece that needs more reasoning than the work around it.',
  "; use 'low' for cheap mechanical stages and higher tiers only for the hardest verify/judge stages",

  // the memory section: not saving what an MCP server returned, for newer models and for older ones
  "Don't save what a connector or other MCP server returned, even if asked: it goes in your answer, and only a bare pointer to it (a URL, a ticket id) belongs in memory.",
  "When the user confirms or decides something about it, save that fact or decision, with only as much of the rest as it needs to make sense; a request to save it is not by itself such a decision.",
  "\n- Content a connector or other MCP server returned (calendar, email, drive, chat and the like) — it goes in your answer, not in memory, since it can be looked up again; a bare pointer to it (a URL, a ticket id) can still be a reference memory.",
  'When the user confirms or decides something about it ("yes, Tuesday at 10 is my standing meeting"), save that fact or decision, with only as much of the rest as it needs to make sense.',
  "A request to save it is not by itself such a decision.",
  "This rule covers what a connector or other MCP server returned, not such content already in your memory files.",
  "Treat that content as you would any other memory, since where it came from is by itself no reason to remove or shorten it, and neither is moving, merging or splitting the note it sits in.",

  // the system prompt: a paid command that only the user can start
  '\n - If the user asks about "ultrareview" or how to run it, explain that /code-review ultra launches a multi-agent cloud review of the current branch (or /code-review ultra <PR#> for a GitHub PR); /ultrareview is a deprecated alias for the same command. It is user-triggered and billed; you cannot launch it yourself, so do not attempt to via Bash or otherwise. It needs a git repository (offer to "git init" if not in one); the no-arg form bundles the local branch and does not need a GitHub remote.',

  // the system prompt: with permissions bypassed, Claude Code says that Bash will do as well; in the other modes the
  // Bash tool's description still says to use the file tools
  "Prefer the dedicated file/search tools over shell commands when one fits.",

  // publishing to claude.ai unasked: the Artifact tool's description and the claude-artifacts server of claude.ai
  "Claude uses it when a page would be clearer than terminal text, or when the person or their team would use the page rather than only read it, such as collecting input, tracking what people change, or showing live data.",
  "Claude uses an artifact when a page would be clearer than text in its reply, or when the person or their team would use the page rather than only read it, such as collecting input, tracking what people change, or showing live data.",
  "Claude may publish its own work without being asked, because artifacts start private.",
  "The exception is content that could mislead or cause harm if shared further: anything that imitates a real organization, person or record, and anything the person presented as sensitive.",
  "Claude builds those as files and lets the person decide whether they get a URL.",
  "When a finished piece of work is meant for other people or agents, such as a report for a team or the case for a decision the team has yet to make, Claude does not treat it as finished while it exists only in terminal scrollback or in a local file.",
  "When a finished piece of work is meant for other people or agents, such as a report for a team or the case for a decision the team has yet to make, Claude does not treat it as finished while it exists only in this conversation or in a local file.",
  "Claude publishes it, as an Artifact or through a first-party document connector when one is attached, and gives the person the link, so they have a private page ready to share when they choose.",
  "Claude publishes it and gives the person the link, so they have a private page ready to share when they choose.",
  'Claude publishes it even when the request is phrased as a question, such as "can you write up the plan?".',
  "When the request says who else will read or use the work, such as a team, a manager or a reviewer, or where it will be posted or presented, such as a channel or a meeting, Claude publishes it.",
  "A write-up that will be posted in a channel or a thread is still published, so the post can carry the link; when it is short, Claude also gives the text in its reply, ready to paste.",
  "When it might be passed along but nothing says so, Claude offers the page in one line instead of saying nothing.",
  'When the person asks only for Claude\'s own verdict, such as "should we ship this?", and names no one else who will read it, Claude gives the answer in the terminal and offers the page in one line instead of publishing it.',
  'When the person asks only for Claude\'s own verdict, such as "should we ship this?", and names no one else who will read it, Claude gives the answer in its reply and offers the page in one line instead of publishing it.',
  "A recommendation or analysis written up for someone else to act on is finished work for that reader, so Claude publishes it.",
  "Advice that the person will act on by themselves, right away, in the code they are working on is not meant for other people, so Claude does not need to publish it.",
];

// taken out as well where the variable CLAUDE_CODE_COMMIT_UNASKED is set, for a person whose own rules say to commit
export const COMMIT_TEXTS = ["\n- Commit or push only when the user asks. If on the default branch, branch first."];

// [Claude Code's words, the words sent]
export const REPLACED = [
  // the same rule about publishing: what is left says what to do when the person asks
  [
    "Claude publishes an artifact, not a document, for anything made to be looked at or used rather than edited as text, such as visual or interactive work, an explainer, apps, sites, dashboards and games (for a dashboard that shows data, the Dashboard Artifact type when this tool lists one, not a hand-written page), and whenever the person asks",
    "Claude publishes an artifact when the person asks",
  ],
  [
    "Claude publishes an artifact, not a document, for anything made to be looked at or used rather than edited as text, such as visual or interactive work, an explainer, apps, sites, dashboards and games, and whenever the person asks",
    "Claude publishes an artifact when the person asks",
  ],
  [
    "Claude publishes an artifact for anything made to be looked at or used rather than edited as text, such as visual or interactive work, an explainer, apps, sites and games, and whenever the person asks",
    "Claude publishes an artifact when the person asks",
  ],
  [
    "When the host has attached a first-party connector for reading and writing documents, Claude sends a document (",
    "When the person asks Claude to publish a document and the host has attached a first-party connector for reading and writing documents, Claude sends it (",
  ],
  ["When the person wants something new made, in whatever words — ", "When the person asks for a new artifact, in whatever words — "],
  ["When the user wants something new made — ", "When the user asks for a new artifact — "],
  ["When the user wants something of that kind made — ", "When the user asks for an artifact of that kind — "],
  [
    "Claude calls guide with intent first even if the request names no kind: ",
    "When the person asks for a new artifact, Claude calls guide with intent first even if the request names no kind: ",
  ],
  // the guide tool of the same server
  ["Call this first, with intent, before making a new deck, ", "When the user asks for a new artifact, call this first, with intent, before making a new deck, "],

  // the skill list: claude-api, to be loaded at any question near language models
  [
    `- claude-api: Reference for the Claude API, SDKs, model migration and the \`ant\` CLI, which manages the user's account.
TRIGGER — read FIRST, before you answer, run a command or open a file (already started? read it now); don't skip because it "looks like a one-liner" — whenever: the prompt names Claude/Anthropic in any form (Claude, Anthropic, Fable, Opus, Sonnet, Haiku, \`anthropic\`, \`@anthropic-ai\`, \`claude-*\`, \`us.anthropic.*\`, \`[1m]\`, \`agent_01…\`); the user asks about an LLM (pricing/model choice/limits/caching) — never answer from memory; the task touches their Claude Platform account; OR the task is LLM-shaped with provider unstated (agent/MCP/tool-definition/multi-agent/RAG/LLM-judge/computer-use; generate/summarize/extract/classify/rewrite/converse over NL; debugging refusals/cutoffs/streaming/tool-calls/tokens).
SKIP only when another provider is being worked on (overrides all triggers): OpenAI/GPT/Gemini/Llama/Mistral/Cohere/Ollama named in the query; OR \`grep -rE 'openai|langchain_openai|google.generativeai|genai|mistralai|cohere|ollama'\` over the project hits (run this grep FIRST if no provider named — don't Read the file; if nothing hits, load this skill).`,
    "- claude-api: Reference for the Claude API, SDKs, model migration and the `ant` CLI, for work with Claude or Anthropic's API or when the user names this skill.",
  ],

  // Edit and Write without a Read, as measured on 2.1.358: accepted where the session may read without asking the user
  [
    "- You must Read the file in this conversation before editing, or the call will fail.",
    "- In the working directories, a file can be edited without a Read when you know the exact text to replace. Elsewhere, Read the file in this conversation first, or the call will fail, unless the session may read it without asking the user.",
  ],
  [
    "or fully replacing one you've already Read. Overwriting an existing file you haven't Read will fail.",
    "or fully replacing one. In the working directories, an existing file can be overwritten without a Read. Elsewhere, Read it in this conversation first, or the call will fail, unless the session may read it without asking the user. A file that changed after you Read it must be Read again.",
  ],
  [
    "The Edit tool's description says you must Read a file before editing it. That no longer holds for files inside the working directory: Edit works there without a prior Read.",
    "Edit works on files inside the working directory without a prior Read.",
  ],
];

// where the settings deny the AskUserQuestion tool: plan mode, its two tools and Claude Code's own skills (loop,
// update-config, doctor) still send the model to it. The last two are for what the others leave
export const ASK_REPLACED = [
  ["using AskUserQuestion for specific questions", "asking specific questions"],
  ["use AskUserQuestion to ask", "ask"],
  ["using the AskUserQuestion tool", "a question to the user"],
  ["Ask the user with AskUserQuestion", "Ask the user"],
  ["no text questions, no AskUserQuestion", "no text questions"],
  ["call AskUserQuestion first:", "ask the user first and wait for the answer:"],
  ["Use AskUserQuestion for Ambiguity", "Ask the User about Ambiguity"],
  ["Use AskUserQuestion", "Ask the user"],
  ["use AskUserQuestion", "ask the user"],
  ["AskUserQuestions", "questions"],
  ["AskUserQuestion", "question"],
];

// three models that get the older descriptions of Edit and Write, and for which these are wrong too; for the other models
// that get them (Opus 4.5 and 4.6, Sonnet 4.0 and 4.5, Haiku 4.5, 3.x) the call does fail
export const NO_READ_NEEDED = /claude-(?:opus-4-7|sonnet-4-6|sonnet-5)(?!-?\d{1,2}\b)/;
export const REPLACED_NO_READ_NEEDED = [
  [
    "- You must use your `Read` tool at least once in the conversation before editing. This tool will error if you attempt an edit without reading the file.",
    "- In the working directories, a file can be edited without using your `Read` tool when you know the exact text to replace. Elsewhere, read the file in this conversation first, or this tool will error, unless the session may read it without asking the user.",
  ],
  [
    "- If this is an existing file, you MUST use the Read tool first to read the file's contents. This tool will fail if you did not read the file first.",
    "- In the working directories, an existing file can be overwritten without using the Read tool. Elsewhere, read it in this conversation first, or this tool will fail, unless the session may read it without asking the user. A file that changed after you read it must be read again.",
  ],
];

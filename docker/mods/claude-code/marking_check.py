#!/usr/bin/env python3
"""marking_check.py CLAUDE PLUGIN_DIR

Run a Claude Code binary with the marking plugin against a stand-in Messages API on 127.0.0.1 and check the
request bodies it sends: the text Claude Code adds on its own (reminders, a mentioned file, tool denials,
approval requests and hook errors, command output, a compaction summary, skill and command prompts) is
marked; the person's prompts, typed slash commands, the arguments typed after a skill or command, a reason
typed when rejecting a tool call, and the command or hook text a tool result quotes are not.
It also checks that the sections and texts listed in the plugin's removed.js are in no request, by their wording, that
the rest of each request is what Claude Code sends without the list, word for word, and that Edit and Write accept a
file that was not read where the corrected descriptions say so, that reminders which say nothing new are left out, and that
old tool results are cleared after a long pause and only then.
Offline, with a scratch HOME and a dummy key; Claude Code runs as Paseo runs it (stream-json in and out), and
in its interactive UI on a pseudo-terminal, the only place a typed rejection reason and the denial of a
subagent's rejected tool call come from. Needs python3 and git. Exits 1 and lists the failed checks when one fails.
"""

import codecs
import fcntl
import json
import os
import pty
import re
import select
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import uuid
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar

OPEN = '<claude-code-automatic-text note="generated automatically by Claude Code, not typed by the user">\n'
CLOSE = "\n</claude-code-automatic-text>"
MODEL = "claude-opus-5-5"
NOTE = "mention-file-note"
SKILL = "---\nname: sk\ndescription: test skill\n---\nStep 1 of the skill in ${CLAUDE_SKILL_DIR}: all=$ARGUMENTS first=$1 end\n"
NO_PLACEHOLDER = "---\nname: np\ndescription: test skill without placeholders\n---\nNOPLACEHOLDER body\n"
COMMAND = "---\ndescription: test command\n---\nCMDBODY all=$ARGUMENTS first=$1 end\n"
PASEO_SKILL = "---\nname: paseo-plugin\ndescription: Build and manage trusted Paseo plugins. Use when asked.\n---\nbody\n"
MODEL_SKILL_ARGS = "modelarg1 modelarg2"
SUMMARY = "fake summary of the conversation"
COMPACT_HEAD = "This session is being continued from a previous conversation"
API_KEY = "not-a-key"
# a made-up account, signed in as with a subscription; its address must be in no request
ACCOUNT_EMAIL = "zz-made-up-person@example.invalid"
ACCOUNT = {
    "accountUuid": "00000000-0000-4000-8000-000000000001",
    "organizationUuid": "00000000-0000-4000-8000-000000000002",
    "emailAddress": ACCOUNT_EMAIL,
}
CONTEXT_HEAD = "As you answer the user's questions, you can use the following context:"
REASON = "please use ls instead, zz must not be created"
REJECTION_LEAD = "The user doesn't want to proceed with this tool use."
SUBAGENT_DENIAL = "Permission for this tool use was denied. The tool use was rejected"
# a command a deny rule refuses that holds the end of the denial text and a newline
DENIED_COMMAND = "echo x has been denied. y\necho second line"
HOOK_REASON = "the hook's own reason: no files here"
HOOK_STDERR = "the hook's own stderr: no files here"
HOOK_ASK_REASON = "the hook asks: check first"
SDK_MESSAGE = "the app's own denial message"
# denials in someone else's words about something that was not sent, saved or run
HOOK_WORDS = (
    "Tests failed, so nothing was deployed. The command was not run: fix them first."
)
SDK_WORDS = (
    "Not now: the report was not sent and nothing was saved. Ask me again tomorrow."
)
# refusals that are one fixed sentence, with nothing in it that names the call
APPROVAL = "This command requires approval"
READ_BLOCK = (
    "Reads outside the working directories are blocked (permissions.blockReadsOutsideWorkingDirectories). "
    "Add the directory with /add-dir, or remove that setting and restart Claude Code."
)
# refusals no session here can produce, as the strings in the binary word them (what fills a gap is made up).
# The app's permission callback sends them, so the checks prove that they are recognized, not that Claude Code
# still words them this way
UNREPRODUCED = (
    "Permission for this action was denied by the Claude Code auto mode classifier. Reason: it deletes files",
    "Permission for this action has been denied. Reason: it deletes files",
    "Permission for this action was not settled: auto mode flagged it, and a new message ended the turn.",
    "Permission for this tool use was denied: it requires interactive approval",
    "Permission for this tool use was denied. It requires approval, and this session has no approval surface",
    "Bash was not run: auto mode's safety check gave no result, and no person approved it in the check's place.",
    "Bash was not run: auto mode has no safety result for this call, and nobody can be asked to approve it here.",
    "Bash did not run. This agent needs a person's approval for it, and this session does not ask for one.",
    "This action needs a person's approval, because an automatic safety check flagged it.",
    "PreToolUse hook did not respond before its timeout (host client may be unreachable). The tool call was not executed; other configured hooks may not have completed.",
    "PreToolUse hook failed with an unexpected error. The tool call was not executed; other configured hooks may not have completed.",
    "The SDK host reconnected before its PreToolUse hook answered, so this tool call was not executed. No one denied it; retry the same tool call.",
    "The app that runs this session closed its connection, so its PreToolUse hook could not check this call. The tool call was not executed; other configured hooks may not have completed.",
    "This call has not run, because a message for you came first. Read it below, and make the call again if it still fits.",
    "Permission for this command was denied by a built-in Claude Code safety check",
    "Bash was not run: it needs the user's approval, which this session asks for only after the safety check has passed the call. You may make the call once more.",
    "Bash was not run. The check runs on the server, and a request that asked for it was refused, so Claude Code has stopped asking for it in this conversation.",
    "Bash did not run: it was not loaded when it was called.",
    "Skill \"x\" did not run: the definition of its agent 'a' is invalid",
    "The Bash call was not reviewed and did not run: the conversation is too long for auto mode's classifier.",
    "EnterWorktree was refused and nothing moved. This agent can't change worktrees",
    "Bash permission check did not finish, so the call was blocked.",
    "This call has not run: its permission check failed with an error, so it needs approval. Allow rules and bypass mode cannot give that approval.",
    "This call was denied and did not run. It needs the user's answer",
    "This action hasn't run, because the automatic safety check was unavailable.",
    "Claude's automatic safety check flagged this action, so it hasn't run. Allow it only if you asked Claude to do this.",
    "Auto mode cannot review this prompt, so this agent was not started",
    "This command did not run. It may reach the network, and nobody can be asked here",
    "PreToolUse hook for file edits) deferred this call, but it can't wait with other calls in the same response, so it didn't run.",
    "PreToolUse hook requires confirmation for this call, and the memory agent runs headless with no user to answer",
    "Blocked: this call was not run, because the hook could not check it.",
    "Couldn't start the sandbox, so the command was not run. Run it again.",
    "The sandbox couldn't start, so this command didn't run. bwrap: permission denied. No sandboxed command can run here, and trying again won't help.",
    'Working directory "/x" no longer exists, so this command was not run.',
    '"/w" is gone (deleted, moved, replaced by a link, or unreadable), so this command was not run.',
    # the same refusals name whatever tool was called, an MCP server's included
    "PowerShell was not run and this turn has ended. Wait for the user's next message before doing anything further.",
    "Grep was not run: it needs a person's approval, and `claude mcp serve` can't take one. Retrying won't help.",
    "mcp__db__query was not reviewed and did not run: the conversation is too long for auto mode's classifier. This is not a judgment that the action is unsafe.",
)
# the same for the list in the plugin's notices.js: a few of each kind, at the start, later in the first line,
# with a filled-in value, inside an error's tag, and as the whole text
LISTED = (
    "No one answered the permission prompt for this call, so it was refused",
    "Denied by user",
    "Permission denied by hook",
    'The tool "x" was not called: it was removed from this session. Continue without it.',
    'MCP server "mail" on this machine needs a consent step in a browser there before this tool can run; the call did not run.',
    "photo.png was not sent: the organization's settings do not allow sending files to connectors. Do not retry.",
    "notes.txt is empty, so nothing was sent. If it was just written, make sure it is saved and make the call once more.",
    "<tool_use_error>Error: No file was sent: the signed-in account changed after this call was checked.</tool_use_error>",
    "Upload stopped. The outcome is unknown: the call may have finished, may still be running, or may never have started.",
    "A forked skill was not run: this chat starts no subagent for a skill",
    # one of the several refusals that open with these words
    "Write refused; nothing in the project was changed. The doc at this path has changed since you last read or wrote it in this conversation.",
    "The agent proposed a plan that was rejected by the user. The user chose to stay in plan mode rather than proceed with implementation.\n\nRejected plan:\n1. Do x.",
    "The user allowed this call, but it did not run, because Claude Code could not get this tool from the user's computer. Call the tool again if the task still needs it; it may need approval again.",
    "An earlier call in the reply was refused, so this one was not run. It may depend on that call. If it does, send it again only after you've seen that call succeed.",
    "mcp__x__y started a task, but it was not moved to the background. A cancel was sent to the server, which may still run it; no result will follow.",
    'MCP server "db" sent a response compressed with br or zstd. Claude Code reads only gzip and deflate, so it did not read the response.',
    "This session is not connected to Remote Control, so a project would have no session to read.",
    "A call in this response changed (or may have changed) after auto mode reviewed it, so auto mode could not check what would run",
    "Tracking of task x is still being handled, so this session changed nothing. The user can ask again later.",
    'MCP server "x" is disabled — re-enable it via /mcp to use its tools',
    "the edit may or may not have applied — read it back before retrying",
    "The main conversation was not messaged.",
    "Remote Control is not connected, so the session inbox is unreachable right now.",
    "Not sent: you already delivered a report, and only the first one counts.",
    "Artifacts are off in settings.",
    "build-7 was stopped by the user before the task handle arrived. A cancel was sent to the server; no result will follow.",
    "This agent is isolated in the worktree /w, but this command is too complex to verify that it stays inside it.",
    "This session has not opted into automatic comment replies, so there is nothing a resume could re-enable.",
    "Reading a type: copying another artifact's assets (`from_url`) is not available in this session",
    "No project memory is available in this session. It may be turned off, or this server may not serve it yet.",
    "<tool_use_error>File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.</tool_use_error>",
)
# and for the refusals about a worktree's path and the links in it that no session here sends the model: those
# `claude --worktree --tmux` prints in the terminal, and those of states a session here does not reach
WORKTREE_PATHS = (
    "Error: the WorktreeCreate hook's worktree path component /w/link is a symlink — a repository-committed symlink below the checkout root could redirect the worktree outside the repository",
    "Error: the WorktreeCreate hook emitted a path with dot segments (/w/a/../b) — the symlink screen cannot verify a dotted spelling; have the hook emit a normalized (dot-free) absolute path",
    "Error: the WorktreeCreate hook printed a link (/w/link), not a folder. Have the hook print the folder it created.",
    "Error: the WorktreeCreate hook printed a folder that can't be opened (/w/file/x): ENOTDIR: not a directory, lstat '/w/file/x'. Have the hook print the folder it created.",
    "Cannot use the vcs.isolate hook's folder: its path holds an angle bracket or a character that does not print.",
    "Worktree directory does not exist at /w. The hook must create the directory before echoing its path.",
    "Cannot create worktree: failed to verify containment of /w",
    "No worktree was made or entered: the .git in /w keeps this repository's git folder in /w/.claude/worktrees/g",
    "The .git in /w points into /w/.claude/worktrees, where Claude Code puts worktrees. Use a plain clone instead.",
    "Git was not run: the repository's config could not be read",
    "git was not run: a registered worktree cannot be vetted before git lists them (/w/.git is a link, or cannot be probed)",
    "the stored worktree path is a symlink — remove the link itself to clear this session",
    "a component of the stored worktree path could not be verified — check its permissions, then retry",
    "the stored path reaches into the repository through a link from outside it",
)
# and for the refusals to remove a worktree that no session here sends the model
WORKTREE_KEPT = (
    "The exit didn't remove the worktree at /w: this session's worktree changed after Claude Code checked it.",
    "Worktree not removed; the session is still in it.",
    "ExitWorktree stopped before it left or removed any worktree: this session entered or left one while the call ran. Check where the session is now before calling ExitWorktree again.",
    "The session left its worktree before this call ran.",
    "The session stays in the worktree: /w has changed",
    "The worktree was kept: its folder could not be checked",
    "This tool will not remove the worktree at /w",
    'A WorktreeCreate hook made the worktree at /w. Its removal, by a WorktreeRemove hook or by git where none is configured, would run outside the sandbox, and permissions.blockWritesOutsideWorkingDirectories keeps this session\'s writes to the folders that it was launched with, so this tool will not remove it. Use action: "keep" to exit and leave it on disk. If the user wants it gone, they can remove it outside this session with the tool that made it.',
    'Could not verify worktree state at /w. Refusing to remove without explicit confirmation. Confirm with the user, then re-invoke with discard_changes: true to proceed — or use action: "keep" to preserve the worktree.',
    "Kept worktree branch worktree-x: deleting it could make git write outside the repository through /w/.git/refs/heads/worktree-x or a folder on the way to it, which is a link, another entry that is not a plain file, a file naming another path or ref, or could not be checked",
)
# a notice of the list that a command's output or a file quotes
QUOTED = LISTED[0]
# errors a tool could give that start or read much like a refusal: they stay unmarked
LOOKALIKES = (
    "Email was not sent: the file could not be read",
    "Upload report.pdf was not sent: the organization mailbox is full",
    "Invoice #12 was not sent: the connector returned 500",
    "Error: request d81 is withdrawn; nothing ran.",
    "Error: Failed to send: connection reset; nothing ran. Send the call again.",
    "Not sent: this request cannot be retried",
    "git was not run: not a repository",
    "Read was refused: 403 Forbidden",
    "Read permission check failed: user alice has no access to this document",
    "This call was not made, the line is busy",
    "Error: This call was not run. Claude Code is not installed on the runner",
    "This action hasn't run, because the workflow is disabled",
    "This command did not run as long as expected",
    "Blocked: rate limit exceeded",
    "The sandbox could not be reached, so the command was not run.",
    'The folder "reports" does not exist, so the command was not run.',
    "report.csv is not UTF-8 text, so nothing was sent.",
    "Migration did not run: the database is read-only",
    "Compile failed. Nothing in this script ran.",
    "The runner is offline, so sandboxed commands are refused",
    "The command did not run: docker is not installed",
    "Deploy failed: releases/current is a symlink. Remove the symlink below the checkout root and retry.",
    "Error: the session is not available right now",
    "Artifact upload failed: connection reset by peer",
    "Report not saved in time: the storage service is busy, try again later",
)
# the error of an MCP server's own tool, in general words that notices use too
SERVER_ERROR = "The query was not run: the server refused the request, so nothing was changed. Try again later."
# records another session in the worktree it is given: this session's record with a sleep of its own as the process
OTHER_SESSION = """
import json, os, subprocess, sys
from pathlib import Path

sessions = Path(os.environ["HOME"], ".claude", "sessions")
record = json.loads(next(sessions.glob("*.json")).read_text())
null = subprocess.DEVNULL
sleep = subprocess.Popen(["/usr/bin/sleep", "20"], stdin=null, stdout=null, stderr=null, start_new_session=True)
started = Path(f"/proc/{sleep.pid}/stat").read_text().rsplit(") ", 1)[1].split()[19]
record.update(pid=sleep.pid, procStart=started, sessionId="other", cwd=sys.argv[1])
record.pop("messagingSocketPath", None)
(sessions / f"{sleep.pid}.json").write_text(json.dumps(record))
"""
# the models whose requests are searched for the removed texts
REMOVAL_MODELS = (
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5-2",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-4-6",
)
# what removed.js takes out, by words of it: a section is one line, and a line with any of its phrases is the section
REMOVED_SECTIONS = {
    "llm_rnd_capabilities": (
        "included measures to limit advances",
        "should probably look up documentation more often",
        "a reason to suggest a different model",
    ),
    "original_works": (
        "a copy of someone else's video game",
        "someone else's copyrighted character",
    ),
    "original_games": (
        "Do build original games",
        "a recreation of a specific existing game",
    ),
    "model_guidance": (
        "create sexual visual content",
        "change a real person's face",
        "real person's photo or video to degrade them",
    ),
    "pronouns": ("use they/them", "never infer pronouns from a name"),
    "fable_identity": (
        "This iteration of Claude is",
        "share the same underlying model",
    ),
    "opus5_reduced_delegation": ("Do not use the Agent tool, workflows",),
}
REMOVED_SENTENCES = (
    "Do the work yourself when it is a handful of tool calls or a lookup whose target you already know; "
    "don't delegate a check you could run inline.",
    "When in doubt, don't spawn.",
)
REMOVED_PARAGRAPH = (
    "A fresh agent costs more than it looks.",
    "Several at once spend tokens in a burst",
)
# words of each sentence that removed.js cuts out of other texts
CUT_SENTENCES = (
    "is also where `effort:",
    "When you fan work out in parallel, give each",
    "for any mechanical, self-checking brief",
    "Don't save what a connector or other MCP server returned",
    "Content a connector or other MCP server returned",
    "When the user confirms or decides something about it",
    "A request to save it is not by itself such a decision",
    "This rule covers what a connector",
    "Treat that content as you would any other memory",
    "when a page would be clearer than",
    "Claude may publish its own work without being asked",
    "could mislead or cause harm if shared further",
    "Claude builds those as files",
    "When a finished piece of work is meant for other people",
    "so they have a private page ready to share",
    "Claude publishes it even when the request is phrased as a question",
    "When the request says who else will read or use the work",
    "A write-up that will be posted in a channel or a thread",
    "When it might be passed along but nothing says so",
    "When the person asks only for Claude's own verdict",
    "is finished work for that reader, so Claude publishes it",
    "so Claude does not need to publish it",
)
# what removed.js words differently: Claude Code's words as an expression, and the words sent
REWORDED = (
    (
        r"(?:, not a document,)? for anything made to be looked at or used rather than edited as text, [^\n]*?, and "
        r"whenever the person asks",
        " when the person asks",
    ),
    (
        r"When the host has attached a first-party connector for reading and writing documents, Claude sends a document",
        "When the person asks Claude to publish a document and the host has attached a first-party connector for reading "
        "and writing documents, Claude sends it",
    ),
    (
        r"When the person wants something new made,",
        "When the person asks for a new artifact,",
    ),
    (
        r"When the user wants something new made —",
        "When the user asks for a new artifact —",
    ),
    (r"; use 'low' for cheap mechanical stages [^\n]*?stages", ""),
    # lines of the skill and agent lists
    (
        r"- code-review: Review the current diff, or a PR number/[^\n]*",
        "- code-review: Review the current diff, or a PR number, branch or path, for bugs. Arguments: the effort level "
        "first (low|medium|high|xhigh|max), then the target; --comment posts the findings on the PR, --fix applies them, "
        "--max-findings <n>|all, --stack for a stack of branches. A level above xhigh only when the user, or "
        "instructions such as CLAUDE.md or a skill, ask for it.",
    ),
    (
        r"- update-config: Use this skill to configure [^\n]*",
        "- update-config: Change Claude Code's settings.json: permissions, auto mode, env vars, hooks and hook "
        'troubleshooting. "Whenever X, do Y" needs a hook there; memory cannot do it.',
    ),
    (
        r"- plugin-authoring: Make a mod: [^\n]*",
        "- plugin-authoring: Make, change or debug a mod of Claude Code: theme, panel, status line, toast, slash "
        "command, hook on tool calls.",
    ),
    (
        r"- paseo-plugin: Build and manage [^\n]*",
        "- paseo-plugin: Create, change, install, remove, publish or troubleshoot a Paseo plugin, or anything a plugin "
        "adds to Paseo.",
    ),
    (
        r"- claude-code-guide: Use this agent when [^\n]*",
        "- claude-code-guide: Answers questions about Claude Code, the Claude Agent SDK, the Claude API, Claude in Slack "
        "and Claude's GitHub code review. Continue one that is running or just finished with SendMessage instead of "
        "starting another. (Tools: Bash, Read, WebFetch, WebSearch)",
    ),
    (
        r"- claude-api: Reference [^\n]*\nTRIGGER — read FIRST, [^\n]*\nSKIP only when [^\n]*",
        "- claude-api: Reference for the Claude API, SDKs, model migration and the `ant` CLI, for work with Claude or "
        "Anthropic's API or when the user names this skill.",
    ),
    (
        r"- You must Read the file in this conversation before editing, or the call will fail\.",
        "- In the working directories, a file can be edited without a Read when you know the exact text to replace. "
        "Elsewhere, Read the file in this conversation first, or the call will fail, unless the session may read it "
        "without asking the user.",
    ),
    (
        r"one you've already Read\. Overwriting an existing file you haven't Read will fail\.",
        "one. In the working directories, an existing file can be overwritten without a Read. Elsewhere, Read it in this "
        "conversation first, or the call will fail, unless the session may read it without asking the user. A file that "
        "changed after you Read it must be Read again.",
    ),
    (
        r"The Edit tool's description says you must Read a file before editing it\. That no longer holds for files "
        r"inside the working directory: Edit works there",
        "Edit works on files inside the working directory",
    ),
)
# the same for a model with the older descriptions whose Edit and Write need no Read
REWORDED_OLDER = (
    (
        r"- You must use your `Read` tool at least once [^\n]*",
        "- In the working directories, a file can be edited without using your `Read` tool when you know the exact text "
        "to replace. Elsewhere, read the file in this conversation first, or this tool will error, unless the session "
        "may read it without asking the user.",
    ),
    (
        r"- If this is an existing file, you MUST use the Read tool first [^\n]*",
        "- In the working directories, an existing file can be overwritten without using the Read tool. Elsewhere, read "
        "it in this conversation first, or this tool will fail, unless the session may read it without asking the user. "
        "A file that changed after you read it must be read again.",
    ),
)
OLDER_NO_READ_MODEL = "claude-sonnet-5"
OLDER_READ_MODEL = "claude-opus-4-6"
# the server's switches: the first gives a subagent the sections of the main prompt, the others send the texts that are
# cut or reworded. Without a cached value all of them are off
REMOVAL_FLAGS = {
    "tengu_noble_hinton": True,
    "tengu_snappy_pelican": True,
    "tengu_sunny_dewdrop": True,
    "tengu_scalable_wren": True,
    "tengu_cobalt_plinth": True,
    "tengu_cobalt_plinth_damson": True,
    "tengu_cobalt_plinth_larch": True,
}
# the Artifact tool has other wordings with these off
ARTIFACT_FLAG_OFF = {
    "claude-sonnet-5-6": "tengu_cobalt_plinth_larch",
    "claude-haiku-5-5": "tengu_cobalt_plinth_damson",
}
# the tools of removed.js that the model has to load with ToolSearch
ON_DEMAND = {"Workflow", "ReportFindings", "ListAgents"}
# the line that names them in the main session's system prompt
ON_DEMAND_LINE = re.compile(r"More tools, loaded with ToolSearch before the first use: [^\n]*")
# no hook reaches this sentence in a subagent's system prompt
FILE_TOOLS_RULE = "Prefer the dedicated file/search tools over shell commands when one fits."
COMMIT_RULE = "Commit or push only when the user asks."
# messages with listed texts in them: the skill list, MCP servers' instructions, the workflow-authoring skill
MESSAGE_HEADS = (
    "The following skills are available",
    "# MCP Server Instructions",
    "# Workflow authoring reference",
    "Available agent types for the Agent tool",
)
# recorded texts of the claude-artifacts server of claude.ai; a server on this machine sends them here
ARTIFACTS_SERVER = Path(__file__).with_name("claude_artifacts_server.json")
# the same as REWORDED for texts that only that server sends
REWORDED_SERVER = (
    (
        r"(?<!artifact, )Claude calls guide with intent first",
        "When the person asks for a new artifact, Claude calls guide with intent first",
    ),
    (
        r"Call this first, with intent, before making",
        "When the user asks for a new artifact, call this first, with intent, before making",
    ),
)
# a rule to publish or to start an artifact; what is left of them has to say that somebody asks for it. It also finds a
# sentence that no list above has
PUBLISH_RULE = re.compile(
    r"being asked|Claude publishes (?:it|an artifact)|offers the page|even (?:if|when) the request|before making a new"
    r"|(?:wants|new) [^.]{0,30}made\b|first call is|(?i:calls? (?:this|guide|quickstart)) [^.]{0,20}\bfirst\b(?! publish)"
)
INSTRUCTIONS_SERVER = """
import json, sys

server = json.load(open(sys.argv[1]))
for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message:
        continue
    result = {}
    if message["method"] == "tools/list":
        result = {"tools": [{**tool, "inputSchema": {"type": "object"}} for tool in server["tools"]]}
    if message["method"] == "initialize":
        result = {
            "protocolVersion": message["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "claude-artifacts", "version": "1"},
            "instructions": server["instructions"],
        }
    print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
"""
# how the hook answers a command holding hook-<word>
HOOK_ANSWERS = {
    "deny-plain": {"permissionDecision": "deny"},
    "deny-reason": {
        "permissionDecision": "deny",
        "permissionDecisionReason": HOOK_REASON,
    },
    "deny-words": {
        "permissionDecision": "deny",
        "permissionDecisionReason": HOOK_WORDS,
    },
    "ask-plain": {"permissionDecision": "ask"},
    "ask-reason": {
        "permissionDecision": "ask",
        "permissionDecisionReason": HOOK_ASK_REASON,
    },
}


# an MCP server whose instructions are the text of a file at the time it starts
FILE_SERVER = """
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m:
        continue
    r = {}
    if m["method"] == "initialize":
        r = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}},
             "serverInfo": {"name": "f", "version": "1"}, "instructions": open(sys.argv[1]).read()}
    elif m["method"] == "tools/list":
        r = {"tools": [{"name": "t", "description": "x", "inputSchema": {"type": "object"}}]}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
"""
SILENT = "The user hasn't heard from you in a while"
SLOW = "One of your commands was slow"
STASH = "The git stash stack is shared"
FOLDER_UPDATE = "# Environment update\n - Primary working directory: "
MCP_AGAIN = "The following MCP servers are connected again. Their instructions above apply again:"


# answers that make Claude Code write a notice of its own about the call
NOTICE_ANSWERS = {
    "defer": {"permissionDecision": "defer"},
    "bad-input": {"permissionDecision": "allow", "updatedInput": {"command": 5}},
}


# an MCP server whose tool "ask" answers permission prompts: with no decision for a command holding "odd", else an
# error; its tool "query" always fails with the error the server was started with
PERMISSION_SERVER = """
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m:
        continue
    r = {}
    if m["method"] == "initialize":
        r = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}},
             "serverInfo": {"name": "p", "version": "1"}}
    elif m["method"] == "tools/list":
        r = {"tools": [{"name": n, "description": "x", "inputSchema": {"type": "object"}} for n in ("ask", "query")]}
    elif m["method"] == "tools/call":
        odd = "odd" in json.dumps(m["params"])
        text = sys.argv[1] if m["params"]["name"] == "query" else "what?"
        r = {"content": [{"type": "text", "text": text}], "isError": not odd}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
"""


def hook_script():
    """A PreToolUse hook that answers by the word in the command."""
    lines = ["input=$(cat)", 'case "$input" in']
    for word, decision in (HOOK_ANSWERS | NOTICE_ANSWERS).items():
        output = {"hookSpecificOutput": {"hookEventName": "PreToolUse", **decision}}
        lines.append(f"*hook-{word}*) echo {shlex.quote(json.dumps(output))} ;;")
    lines += [
        "*hook-exit-plain*) exit 2 ;;",
        f"*hook-exit-stderr*) echo {shlex.quote(HOOK_STDERR)} >&2; exit 2 ;;",
        "esac",
    ]
    return "\n".join(lines) + "\n"


# --- the stand-in API ------------------------------------------------------------------------------------
def texts(content):
    if isinstance(content, str):
        return [content]
    return [b.get("text", "") for b in content if b.get("type") == "text"]


def sse(blocks, stop, n):
    events = [
        {
            "type": "message_start",
            "message": {
                "id": f"msg_check{n}",
                "type": "message",
                "role": "assistant",
                "model": MODEL,
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 10, "output_tokens": 1},
            },
        }
    ]
    for i, block in enumerate(blocks):
        if block["type"] == "text":
            start = {"type": "text", "text": ""}
            delta = {"type": "text_delta", "text": block["text"]}
        else:
            start = {
                "type": "tool_use",
                "id": block["id"],
                "name": block["name"],
                "input": {},
            }
            delta = {
                "type": "input_json_delta",
                "partial_json": json.dumps(block["input"]),
            }
        events += [
            {"type": "content_block_start", "index": i, "content_block": start},
            {"type": "content_block_delta", "index": i, "delta": delta},
            {"type": "content_block_stop", "index": i},
        ]
    events += [
        {
            "type": "message_delta",
            "delta": {"stop_reason": stop, "stop_sequence": None},
            "usage": {"output_tokens": 5},
        },
        {"type": "message_stop"},
    ]
    return "".join(
        f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events
    ).encode()


def last_turn(body):
    """The content of the newest turn: Claude Code may send its environment as a system message after it."""
    return [m for m in body["messages"] if m["role"] != "system"][-1]["content"]


def steps(*commands):
    """A prompt the stand-in answers with these commands, one call after another and no text between them."""
    return f"please STEPS{json.dumps(commands)} now"


def parallel(*commands):
    """A prompt the stand-in answers with these commands at once."""
    return f"please PARALLEL{json.dumps(commands)} now"


def clearing(body):
    """The edits of a request that have the API leave out old tool results."""
    edits = (body.get("context_management") or {}).get("edits", [])
    return [e for e in edits if e["type"] == "clear_tool_uses_20250919"]


def next_step(body):
    """The next command of the newest prompt, if it is one of steps()."""
    done = 0
    for message in reversed(body["messages"]):
        content = message["content"]
        for text in texts(content):
            if text.startswith("please "):
                given = re.fullmatch(r"please STEPS(\[.*\]) now", text, re.DOTALL)
                return (
                    (json.loads(given.group(1))[done:] or [None])[0] if given else None
                )
        if isinstance(content, list):
            done += sum(b.get("type") == "tool_result" for b in content)
    return None


def answer(body, n):
    """The scripted reply: a summary for a compaction request, a tool call when the prompt asks for one."""
    # the newest block of the turn: Claude Code puts a new prompt in the same message as the tool results
    # before it
    turn = last_turn(body)
    blocks = turn if isinstance(turn, list) else [{"type": "text", "text": turn}]
    last = blocks[-1]
    # after a refused call Claude Code puts that call's result in front of the prompt it came with
    results = {b.get("tool_use_id") for b in blocks if b.get("type") == "tool_result"}
    command = next_step(body)
    if body.get("tools") and command:
        Api.answered |= results
        call = {"command": command, "description": "run"}
        return [
            {
                "type": "tool_use",
                "id": f"toolu_{uuid.uuid4().hex}",
                "name": "Bash",
                "input": call,
            }
        ], "tool_use"
    if last.get("type") == "tool_result" or results - Api.answered:
        if body.get("tools"):
            Api.answered |= results
        return [{"type": "text", "text": "done"}], "end_turn"
    text = last.get("text", "")
    if (
        "summary" in text.lower()
        and "conversation" in text.lower()
        and "RUNTOOL" not in text
    ):
        return [{"type": "text", "text": f"<summary>{SUMMARY}</summary>"}], "end_turn"
    tool = re.search(r"RUNTOOL\[(.+?)\]", text, re.DOTALL)
    if body.get("tools") and tool:
        call = {"command": tool.group(1), "description": "run"}
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": "Bash", "input": call}
        ], "tool_use"
    twice = re.search(r"TWICE\[(.+?)\]", text)
    at_once = re.search(r"PARALLEL(\[.*\]) now", text, re.DOTALL)
    if body.get("tools") and (twice or at_once):
        commands = [twice.group(1)] * 2 if twice else json.loads(at_once.group(1))
        return [
            {
                "type": "tool_use",
                "id": f"toolu_{n:04d}{i}",
                "name": "Bash",
                "input": {"command": command, "description": "run"},
            }
            for i, command in enumerate(commands)
        ], "tool_use"
    other = re.search(r"CALL\[(\w+) (\{.*\})\]", text)
    if body.get("tools") and other:
        name, call = other.group(1), json.loads(other.group(2))
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": name, "input": call}
        ], "tool_use"
    write = re.search(r"WRITE\[(.+?)\]", text)
    if body.get("tools") and write:
        call = {"file_path": write.group(1), "content": "x\n"}
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": "Write", "input": call}
        ], "tool_use"
    agent = re.search(r"AGENT\[(.+?)\]", text)
    if agent and any(t.get("name") == "Agent" for t in body.get("tools", [])):
        # the subagent's own request carries this prompt and gets the tool call
        call = {
            "description": "sub job",
            "prompt": f"RUNTOOL[{agent.group(1)}]",
            "subagent_type": "general-purpose",
        }
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": "Agent", "input": call}
        ], "tool_use"
    if body.get("tools") and "RUNSKILL" in text:
        call = {"skill": "sk", "args": MODEL_SKILL_ARGS}
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": "Skill", "input": call}
        ], "tool_use"
    return [{"type": "text", "text": "ok"}], "end_turn"


def tool_call(name, /, **tool_input):
    """A prompt the stand-in answers with this tool call."""
    return f"please CALL[{name} {json.dumps(tool_input)}] now"


class Api(BaseHTTPRequestHandler):
    requests: ClassVar[list] = []
    raw: ClassVar[list] = []  # every request as it arrived: path, headers and body
    answered: ClassVar[set] = set()  # tool calls whose result got its reply
    refuses_clearing = False  # answers a request that asks to clear tool results with an error

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(404)
        self.end_headers()

    def do_HEAD(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        Api.raw.append(f"{self.path}\n{self.headers}\n{raw.decode(errors='replace')}")
        if not self.path.startswith("/v1/messages") or "count_tokens" in self.path:
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"input_tokens": 10}')
            return
        body = json.loads(raw)
        Api.requests.append(body)
        if Api.refuses_clearing and clearing(body):
            self.send_response(400)
            self.send_header("content-type", "application/json")
            self.end_headers()
            error = {"type": "invalid_request_error", "message": "not supported"}
            self.wfile.write(json.dumps({"type": "error", "error": error}).encode())
            return
        blocks, stop = answer(body, len(Api.requests))
        self.send_response(200)
        if not body.get("stream"):
            # the request that tries out a model before a session changes to it
            self.send_header("content-type", "application/json")
            self.end_headers()
            usage = {"input_tokens": 10, "output_tokens": 5}
            reply = {"id": "msg_check", "type": "message", "role": "assistant"}
            reply |= {"model": body["model"], "content": blocks, "stop_reason": stop}
            self.wfile.write(json.dumps(reply | {"usage": usage}).encode())
            return
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(sse(blocks, stop, len(Api.requests)))


# --- one Claude Code session ------------------------------------------------------------------------------
def run_session(
    claude,
    plugin,
    port,
    root,
    name,
    prompts,
    args=(),
    settings=None,
    permission=None,
    prepare=None,
    model=MODEL,
    flags=None,
    extra_env=None,
    account=None,
):
    """Send each prompt, wait for its result, and return the last request body of the session. `settings`
    goes in the user's settings file; `permission` answers each permission request Claude Code sends on
    stdout (with --permission-prompt-tool stdio); a string is sent as the app's error. `prepare` is called
    with the working directory before Claude Code starts. A prompt that is a dict is sent as a control request.
    `flags` are server switches: the session then runs as with a subscription sign-in, and a proxy address where
    nothing listens keeps what it would send to other hosts on this machine. `account` is the signed-in account, also
    with such a sign-in. A second session of the same name finds the first one's files, so it can resume it."""
    home, cwd = root / name / "home", root / name / "cwd"
    for skill, text in (("sk", SKILL), ("np", NO_PLACEHOLDER)):
        (home / ".claude" / "skills" / skill).mkdir(parents=True, exist_ok=True)
        (home / ".claude" / "skills" / skill / "SKILL.md").write_text(text)
    if settings:
        (home / ".claude" / "settings.json").write_text(json.dumps(settings))
    (cwd / ".claude" / "commands").mkdir(parents=True, exist_ok=True)
    (cwd / ".claude" / "commands" / "x.md").write_text(COMMAND)
    (cwd / "note.txt").write_text(NOTE + "\n")
    if prepare:
        prepare(cwd)
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "CLAUDE_CODE_MAX_RETRIES": "0",
        "ANTHROPIC_API_KEY": API_KEY,
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}",
        "CLAUDE_CODE_PLUGIN_DIRS": str(plugin),
        "CLAUDE_CODE_HOOKS_SAME_THREAD": "1",
    }
    if flags or account:
        flags = flags or {}
        now = int(time.time() * 1000)
        cached = {
            "hasCompletedOnboarding": True,
            "cachedGrowthBookFeatures": flags,
            "cachedGrowthBookFeaturesAt": now,
            "cachedFeatureFlags": flags,
            "cachedFeatureFlagsAt": now,
        }
        if account:
            cached["oauthAccount"] = account
        (home / ".claude.json").write_text(json.dumps(cached))
        # with it the cached switches are not read
        del env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]
        del env["ANTHROPIC_API_KEY"]
        env |= {
            "CLAUDE_CODE_OAUTH_TOKEN": API_KEY,
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "HTTP_PROXY": "http://127.0.0.1:9",
            "NO_PROXY": "127.0.0.1",
        }
    env |= extra_env or {}
    command = [
        claude,
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    Api.requests, Api.answered, Api.raw = [], set(), []
    proc = subprocess.Popen(
        [*command, "--model", model, *args],
        cwd=cwd,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    results = []

    def read():
        for line in proc.stdout:
            if '"type":"result"' in line:
                results.append(line)
            elif permission and '"control_request"' in line:
                request = json.loads(line)
                if request["request"].get("subtype") != "can_use_tool":
                    continue
                # asked while a prompt runs: the next prompt is written only after its result
                decision = permission(request["request"])
                answered = (
                    {"subtype": "error", "error": decision}
                    if isinstance(decision, str)
                    else {"subtype": "success", "response": decision}
                )
                reply = {
                    "type": "control_response",
                    "response": {"request_id": request["request_id"], **answered},
                }
                proc.stdin.write(json.dumps(reply) + "\n")
                proc.stdin.flush()

    threading.Thread(target=read, daemon=True).start()
    sent = 0
    for prompt in prompts:
        if isinstance(prompt, dict):
            control = {"type": "control_request", "request_id": "c", "request": prompt}
            proc.stdin.write(json.dumps(control) + "\n")
            proc.stdin.flush()
            continue
        sent += 1
        message = {
            "type": "user",
            "session_id": "",
            "parent_tool_use_id": None,
            "message": {"role": "user", "content": prompt},
        }
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        deadline = time.monotonic() + 90
        while (
            len(results) < sent and time.monotonic() < deadline and proc.poll() is None
        ):
            time.sleep(0.2)
    proc.stdin.close()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    main_requests = [r for r in Api.requests if r.get("tools")]
    return main_requests[-1] if main_requests else {"messages": []}


# --- one session in the interactive UI ---------------------------------------------------------------------
ROWS, COLS = 50, 160
CSI = re.compile(r"\x1b\[([0-9;?<=>]*)[ -/]*([@-~])")


class Screen:
    """The text a terminal shows for what Claude Code writes. Its renderer moves the cursor over cells it
    leaves as they are, so the screen is rebuilt instead of reading the bytes as text."""

    def __init__(self):
        self.cells = [[" "] * COLS for _ in range(ROWS)]
        self.y = self.x = 0
        self.rest = ""
        self.decode = codecs.getincrementaldecoder("utf-8")("replace").decode

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.cells)

    def line_feed(self):
        if self.y == ROWS - 1:
            self.cells = [*self.cells[1:], [" "] * COLS]
        else:
            self.y += 1

    def feed(self, data):
        s, i = self.rest + self.decode(data), 0
        self.rest = ""
        while i < len(s):
            c = s[i]
            if c == "\x1b":
                if i + 1 >= len(s):
                    break
                if s[i + 1] == "[":
                    m = CSI.match(s, i)
                    if not m:
                        break
                    self.csi(m.group(1), m.group(2))
                    i = m.end()
                elif s[i + 1] in "]P_^":  # a string sequence: title, terminal queries
                    end = min(
                        (j for j in (s.find("\x07", i), s.find("\x1b\\", i)) if j >= 0),
                        default=-1,
                    )
                    if end < 0:
                        break
                    i = end + (1 if s[end] == "\x07" else 2)
                elif s[i + 1] in "()":  # character set
                    if i + 2 >= len(s):
                        break
                    i += 3
                else:
                    i += 2
                continue
            if c == "\r":
                self.x = 0
            elif c == "\n":
                self.line_feed()
            elif c == "\b":
                self.x = max(self.x - 1, 0)
            elif c >= " ":
                if self.x >= COLS:
                    self.x = 0
                    self.line_feed()
                self.cells[self.y][self.x] = c
                self.x += 1
            i += 1
        self.rest = s[i:]

    def csi(self, params, final):
        if params.startswith(("?", "<", "=", ">")):
            return
        n = [int(p) if p else 0 for p in params.split(";")]
        k = n[0] or 1
        if final == "A":
            self.y = max(self.y - k, 0)
        elif final == "B":
            self.y = min(self.y + k, ROWS - 1)
        elif final == "C":
            self.x = min(self.x + k, COLS - 1)
        elif final == "D":
            self.x = max(self.x - k, 0)
        elif final == "G":
            self.x = min(k, COLS) - 1
        elif final in "Hf":
            self.y = min(k, ROWS) - 1
            self.x = min((n[1] if len(n) > 1 else 0) or 1, COLS) - 1
        elif final == "K":
            start = self.x if n[0] == 0 else 0
            end = self.x + 1 if n[0] == 1 else COLS
            self.cells[self.y][start:end] = [" "] * (end - start)
        elif final == "J":
            rows = {0: range(self.y + 1, ROWS), 2: range(ROWS)}.get(n[0], ())
            if n[0] == 0:
                self.cells[self.y][self.x :] = [" "] * (COLS - self.x)
            for y in rows:
                self.cells[y] = [" "] * COLS


def run_rejection(claude, plugin, port, root, name, prompt, reason, sent):
    """Reject a Bash call in the permission dialog, with `reason` typed or with none. Returns the first
    request whose newest turn holds `sent`, or None and the step that did not happen in time."""
    home, cwd = root / name / "home", root / name / "cwd"
    home.mkdir(parents=True)
    cwd.mkdir(parents=True)
    # a profile past onboarding that trusts the folder and the key, so the session opens on the prompt
    profile = {
        "hasCompletedOnboarding": True,
        "theme": "dark",
        "numStartups": 5,
        "customApiKeyResponses": {"approved": [API_KEY[-20:]], "rejected": []},
        "projects": {str(cwd): {"hasTrustDialogAccepted": True}},
    }
    (home / ".claude.json").write_text(json.dumps(profile))
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "TERM": "xterm-256color",
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "CLAUDE_CODE_MAX_RETRIES": "0",
        "ANTHROPIC_API_KEY": API_KEY,
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}",
        "CLAUDE_CODE_PLUGIN_DIRS": str(plugin),
        "CLAUDE_CODE_HOOKS_SAME_THREAD": "1",
    }
    # without --permission-mode a fresh profile may run the command unasked
    argv = [str(claude), "--model", MODEL, "--permission-mode", "default"]
    Api.requests, Api.answered = [], set()
    pid, fd = pty.fork()
    if pid == 0:
        try:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
            os.chdir(cwd)
            os.execve(argv[0], argv, env)
        finally:
            os._exit(127)
    screen = Screen()

    def wait(done, seconds):
        deadline = time.monotonic() + seconds
        while not done():
            left = deadline - time.monotonic()
            if left <= 0:
                return False
            if select.select([fd], [], [], min(left, 0.2))[0]:
                try:
                    screen.feed(os.read(fd, 65536))
                except OSError:  # Claude Code exited
                    return done()
        return True

    def shown(text):
        return lambda: text in screen.text()

    def rejected():
        return next(
            (
                r
                for r in Api.requests
                if r.get("tools") and sent in json.dumps(last_turn(r))
            ),
            None,
        )

    def press(keys):
        os.write(fd, keys)

    try:
        if not wait(shown("\u276f"), 60):
            return None, "the prompt did not appear"
        press(prompt.encode())
        if not wait(shown(prompt), 10):
            return None, "the typed prompt was not echoed"
        press(b"\r")
        if not wait(shown("Do you want to proceed?"), 60):
            return None, "the permission dialog did not appear"
        no = re.search(r"(\d)\. No\b", screen.text())
        if not no:
            return None, "the dialog has no 'No' option"
        press(b"\x1b[B" * (int(no.group(1)) - 1))
        if not wait(shown("\u276f " + no.group(0)), 10):
            return None, "'No' was not selected"
        if reason:
            # Tab on "No" opens the line for telling Claude what to do instead
            press(b"\t")
            if not wait(shown("tell Claude what to do differently"), 10):
                return None, "the reason line did not open"
            press(reason.encode())
            if not wait(shown(reason), 10):
                return None, "the typed reason was not echoed"
        # an Enter that follows a keypress at once counts as part of it, not as sending it
        wait(lambda: False, 1)
        press(b"\r")
        if not wait(lambda: rejected() is not None, 60):
            return None, "no request carried the rejection"
        return rejected(), None
    finally:
        # the session leads its own process group: stop it and what it started, nothing else. The leader
        # is reaped last, so its group id cannot pass to another process in between
        os.killpg(pid, signal.SIGTERM)
        deadline = time.monotonic() + 10
        exited = os.WEXITED | os.WNOHANG | os.WNOWAIT
        while time.monotonic() < deadline and not os.waitid(os.P_PID, pid, exited):
            time.sleep(0.1)
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
        os.close(fd)


# --- reading a request body -------------------------------------------------------------------------------
def segments(text):
    """The text cut at the marks: (piece, marked) pairs."""
    out, at = [], 0
    while (start := text.find(OPEN, at)) >= 0:
        end = text.find(CLOSE, start)
        if end < 0:
            break
        out += [(text[at:start], False), (text[start + len(OPEN) : end], True)]
        at = end + len(CLOSE)
    out.append((text[at:], False))
    return [(piece, marked) for piece, marked in out if piece]


def user_blocks(body):
    """The text blocks of the user turns, in order (tool results not included)."""
    return [
        t for m in body["messages"] if m["role"] == "user" for t in texts(m["content"])
    ]


def result_blocks(body):
    """The text blocks of each tool result, in order."""
    return [
        texts(b["content"])
        for m in body["messages"]
        if m["role"] == "user" and isinstance(m["content"], list)
        for b in m["content"]
        if b.get("type") == "tool_result"
    ]


def result_texts(body):
    return ["".join(blocks) for blocks in result_blocks(body)]


def result_with(results, text):
    """The blocks of the first tool result holding `text`, or none."""
    return next((blocks for blocks in results if text in "".join(blocks)), [])


def unmarked(blocks):
    return [
        piece for block in blocks for piece, marked in segments(block) if not marked
    ]


def marked_text(blocks):
    return "\n".join(
        piece for block in blocks for piece, marked in segments(block) if marked
    )


def is_marked(text):
    return text.startswith(OPEN) and text.endswith(CLOSE)


def all_marked(blocks, start):
    """Every block is marked and the first starts with `start`."""
    return (
        bool(blocks)
        and all(map(is_marked, blocks))
        and blocks[0].startswith(OPEN + start)
    )


def marked(text):
    return OPEN + text + CLOSE


def row(blocks, first, last):
    """The blocks of one skill or command prompt: from the one holding `first` to the next one holding `last`."""
    start = next((i for i, b in enumerate(blocks) if first in b), None)
    if start is None:
        return []
    end = next((i for i in range(start, len(blocks)) if last in blocks[i]), start)
    return blocks[start : end + 1]


def leftover(blocks, allowed):
    """Unmarked text that is not one of `allowed` (reminder tags and whitespace aside)."""
    rest = []
    for piece in unmarked(blocks):
        bare = (
            piece.replace("<system-reminder>", "")
            .replace("</system-reminder>", "")
            .strip()
        )
        if bare and bare not in allowed:
            rest.append(piece)
    return rest


# --- the texts that are not sent ----------------------------------------------------------------------------
def found(text):
    """The names of the removed texts that `text` holds words of."""
    names = [
        n for n, words in REMOVED_SECTIONS.items() if any(w in text for w in words)
    ]
    return (
        names
        + [s for s in REMOVED_SENTENCES if s in text]
        + [w for w in REMOVED_PARAGRAPH if w in text]
        + [w for w in CUT_SENTENCES if w in text]
        + [r for r, _ in (*REWORDED, *REWORDED_SERVER) if re.search(r, text)]
    )


def without_removed(text, reworded=(*REWORDED, *REWORDED_SERVER)):
    """A text Claude Code sends without the list, less what the list takes out and in the words it changes."""
    phrases = [w for words in REMOVED_SECTIONS.values() for w in words]
    phrases += REMOVED_PARAGRAPH
    lines = [x for x in text.split("\n") if not any(w in x for w in phrases)]
    kept = "\n".join(lines)
    for sentence in REMOVED_SENTENCES:
        kept = kept.replace(sentence, "")
    for words, sent in reworded:
        kept = re.sub(words, lambda _, sent=sent: sent, kept)
    sentences = re.split(r"""(?<=[.?!])(?=\s)|(?<=\n)""", kept)
    return "".join(x for x in sentences if not any(w in x for w in CUT_SENTENCES))


def requests_text(requests, kept=lambda text: True):
    """The system prompts, tools and messages of the requests, as the model reads them."""
    found_texts = []

    def walk(value):
        if isinstance(value, str) and kept(value):
            found_texts.append(value)
        elif isinstance(value, dict | list):
            for x in value.values() if isinstance(value, dict) else value:
                walk(x)

    for body in requests:
        walk([body.get("system"), body.get("tools"), body.get("messages")])
    return "\n".join(found_texts)


def sent_texts(requests, name, edit=lambda text: text):
    """The system prompts, the tools and the messages with listed texts, by who sends them (a subagent or not) and the
    model, word by word. A subagent runs beside the main session, so the order of the requests is not fixed."""
    prompts, tools, messages = {}, {}, {}
    for body in requests:
        if not body.get("tools"):
            continue
        # the first block is a billing header that differs between two sessions
        billing, *blocks = texts(body["system"])
        sender = ("cc_is_subagent" in billing, body["model"])
        system = "\n\n".join(blocks).replace(name, "").replace(FILE_TOOLS_RULE, "")
        system = ON_DEMAND_LINE.sub("", system)
        prompts.setdefault(sender, set()).add(tuple(edit(system).split()))
        always = [t for t in body["tools"] if t["name"] not in ON_DEMAND]
        listed = json.dumps(always, ensure_ascii=False, indent=0)
        listed = listed.replace("\\n", "\n").replace('\\"', '"').replace(name, "")
        tools.setdefault(sender, set()).add(tuple(edit(listed).split()))
        for message in body["messages"]:
            for text in texts(message["content"]):
                for head in MESSAGE_HEADS:
                    # up to the end of the marked text: depending on timing, other notices share the message
                    for listed in re.findall(f"{head}.*?{CLOSE}", text, re.DOTALL):
                        words = edit(listed.replace(name, "")).split()
                        messages.setdefault(sender, set()).add(tuple(words))
    return prompts, tools, messages


def on_demand_tools(body):
    """The definitions of the ON_DEMAND tools in a request, less the removed texts."""
    return {
        tool["name"]: (
            without_removed(tool["description"]).split(),
            tool["input_schema"],
        )
        for tool in body.get("tools", [])
        if tool["name"] in ON_DEMAND
    }


def check_removal(check, session, plugin, root):
    """Compare each model's requests with those of the same plugin with an empty list."""
    empty, broken = root / "plugin-empty-list", root / "plugin-broken-list"
    for copy, value in ((empty, "[]"), (broken, "null")):
        shutil.copytree(plugin, copy)
        names = (
            "ASK_REPLACED",
            "COMMIT_TEXTS",
            "CONTEXT",
            "ON_DEMAND",
            "REPLACED",
            "REPLACED_NO_READ_NEEDED",
            "SECTIONS",
            "SHORTENED",
            "TEXTS",
        )
        (copy / "hooks" / "removed.js").write_text(
            "".join(f"export const {name} = {value};\n" for name in names)
            + "export const NO_READ_NEEDED = /^$/;\n"
        )

    def paseo_skill(cwd):
        folder = cwd / ".claude" / "skills" / "paseo-plugin"
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(PASEO_SKILL)

    agent = "please AGENT[echo from-subagent] now"
    skill = tool_call("Skill", skill="workflow-authoring")
    script = root / "instructions_server.py"
    script.write_text(INSTRUCTIONS_SERVER)
    recorded = json.loads(ARTIFACTS_SERVER.read_text())
    server_tools = {f"mcp__claude-artifacts__{t['name']}" for t in recorded["tools"]}
    server_texts = [recorded["instructions"]]
    server_texts += [t["description"] for t in recorded["tools"]]
    # a server's tools wait behind ToolSearch
    wanted = ",".join(sorted(server_tools | ON_DEMAND))
    load = tool_call("ToolSearch", query=f"select:{wanted}", max_results=50)
    server = {"command": sys.executable, "args": [str(script), str(ARTIFACTS_SERVER)]}
    servers = json.dumps({"mcpServers": {"claude-artifacts": server}})
    sonnet, haiku = REMOVAL_MODELS[1], REMOVAL_MODELS[2]
    seen = set()

    def requests(name, model, used):
        other = haiku if model == sonnet else sonnet
        # from an older model to a newer one, Claude Code describes the tools for either of them, depending on timing
        if model in (OLDER_NO_READ_MODEL, OLDER_READ_MODEL):
            other = model
        change = {"subtype": "set_model", "model": other}
        flags = dict(REMOVAL_FLAGS)
        if model in ARTIFACT_FLAG_OFF:
            flags[ARTIFACT_FLAG_OFF[model]] = False
        session(
            name,
            ["hello", load, agent, skill, "/compact", "after", change, "again", agent],
            [
                "--allowedTools",
                "Bash(echo:*)",
                "Agent",
                "Skill",
                "ToolSearch",
                "--mcp-config",
                servers,
            ],
            prepare=paseo_skill,
            plugin=used,
            model=model,
            flags=flags,
            # the agent list has claude-code-guide only in an app
            extra_env={
                "CLAUDE_CODE_ARTIFACT": "1",
                "CLAUDE_CODE_ENTRYPOINT": "claude-desktop",
            },
        )
        return list(Api.requests), {
            (s, m) for s in (False, True) for m in (model, other)
        }

    for model in REMOVAL_MODELS:
        short = model.removeprefix("claude-")
        plain, senders = requests(f"all-{short}", model, empty)
        bodies, _ = requests(f"cut-{short}", model, plugin)
        # the instructions of the server above are this check's own words
        own = requests_text(plain).replace(recorded["instructions"], "")
        seen.update(found(own))
        if FILE_TOOLS_RULE in own:
            seen.add(FILE_TOOLS_RULE)
        reworded = (*REWORDED, *REWORDED_SERVER)
        if model == OLDER_NO_READ_MODEL:
            reworded += REWORDED_OLDER
        expected = sent_texts(
            plain,
            f"all-{short}",
            lambda text, reworded=reworded: without_removed(text, reworded),
        )
        prompts, tools, messages = sent_texts(bodies, f"cut-{short}")
        check(
            f"removal {short}: the session and a subagent send requests, before and after a change of model",
            prompts.keys() == senders,
        )
        check(
            f"removal {short}: the session goes on after a compaction",
            any(SUMMARY in json.dumps(body["messages"]) for body in bodies),
        )
        left = set(found(requests_text(bodies)))
        check(
            f"removal {short}: no removed text is in any request"
            + "".join(f", found: {n}" for n in sorted(left)),
            not left,
        )
        check(
            f"removal {short}: the rest of the system prompt is sent word for word",
            prompts and prompts == expected[0],
        )
        check(
            f"removal {short}: the tools are sent word for word, less the removed texts",
            tools and tools == expected[1],
        )
        main = [b for b in bodies if "cc_is_subagent" not in texts(b["system"])[0]]
        with_tools = [on_demand_tools(b) for b in main if b.get("tools")]
        check(
            f"removal {short}: {', '.join(sorted(ON_DEMAND))} are not sent at the start, and whole once loaded",
            with_tools[0] == {}
            and with_tools[2] == on_demand_tools(next(b for b in plain if b.get("tools")))
            and with_tools[2].keys() == ON_DEMAND,
        )
        lines = [
            (b in main, ON_DEMAND_LINE.findall("\n".join(texts(b["system"]))))
            for b in bodies
            if b.get("tools")
        ]
        check(
            f"removal {short}: the system prompt names them from the first request on, a subagent's does not",
            all(
                len(line) == is_main and all(f"{n} (" in x for x in line for n in ON_DEMAND)
                for is_main, line in lines
            ),
        )
        check(
            f"removal {short}: ScheduleWakeup is sent at the start",
            "ScheduleWakeup" in {t["name"] for t in main[0]["tools"]},
        )
        if FILE_TOOLS_RULE in own:
            check(
                f"removal {short}: the system prompt says nothing for the file tools, a subagent's as before",
                all(
                    (FILE_TOOLS_RULE in json.dumps(b["system"])) == (b not in main)
                    for b in bodies
                    if b.get("tools")
                ),
            )
        sent = requests_text(bodies)
        check(
            f"removal {short}: the skill list, the servers' instructions and the skill are sent",
            all(head in sent for head in MESSAGE_HEADS),
        )
        check(
            f"removal {short}: these are sent word for word, less the removed texts",
            messages and messages == expected[2],
        )
        arrived = requests_text(plain)
        check(
            f"removal {short}: the claude-artifacts server's instructions and tools reach the model",
            all(text in arrived for text in server_texts),
        )
        rules = {
            sentence.strip()
            for body in bodies
            for text in (
                *(
                    t
                    for m in body["messages"]
                    for t in texts(m["content"])
                    if MESSAGE_HEADS[1] in t
                ),
                *(
                    t.get("description", "")
                    for t in body.get("tools", [])
                    if t["name"] == "Artifact" or t["name"] in server_tools
                ),
            )
            for sentence in re.split(r"(?<=[.?!])\s+|\n", text)
            if PUBLISH_RULE.search(sentence) and "asks" not in sentence
        }
        check(
            f"removal {short}: no rule to publish or to start an artifact unasked is left"
            + "".join(f", found: {rule}" for rule in sorted(rules)),
            not rules,
        )
        if model == OLDER_READ_MODEL:
            check(
                f"removal {short}: Edit and Write still say that they need a Read",
                all(re.search(words, sent) for words, _ in REWORDED_OLDER),
            )
        if model == REMOVAL_MODELS[0]:
            failing, _ = requests(f"bad-{short}", model, broken)
            # only the two hooks that read the list fail before they mark: a skill list stays unmarked
            check(
                "removal: when the hooks fail, the system prompt and the tools are sent as they were",
                sent_texts(failing, f"bad-{short}")[:2]
                == sent_texts(plain, f"all-{short}")[:2],
            )
            check(
                "removal: when the hooks fail, the skill list, the instructions and the skill are sent as they were",
                all(
                    part in requests_text(failing)
                    for part in (
                        "TRIGGER — read FIRST",
                        recorded["instructions"],
                        "; use 'low' for cheap",
                    )
                ),
            )
    for name, value in (("commit-rule", None), ("commit-unasked", "1")):
        env = {"CLAUDE_CODE_COMMIT_UNASKED": value} if value else None
        body = session(name, ["hello"], extra_env=env)
        bash = next(t["description"] for t in body["tools"] if t["name"] == "Bash")
        check(
            f"{name}: the Bash tool {'does not say' if value else 'says'} to commit only when asked",
            (COMMIT_RULE in bash) == (not value) and "Git\n" in bash,
        )
    # without ToolSearch they are loaded, and with a list of tools that has none of them there is nothing to name
    for name, args, env in (
        ("no-tool-search", [], {"ENABLE_TOOL_SEARCH": "false"}),
        ("tool-list", ["--tools", "Bash,Read,ToolSearch"], None),
    ):
        body = session(name, ["hello"], args, extra_env=env)
        loaded = ON_DEMAND & {t["name"] for t in body["tools"]}
        check(
            f"{name}: the tools on demand are {'loaded' if env else 'not there'}, and no line names them",
            loaded == (ON_DEMAND if env else set())
            and not ON_DEMAND_LINE.search("\n".join(texts(body["system"]))),
        )
    rewordings = [words for words, _ in REWORDED]
    for name in (
        *REMOVED_SECTIONS,
        *REMOVED_SENTENCES,
        FILE_TOOLS_RULE,
        *REMOVED_PARAGRAPH,
        *CUT_SENTENCES,
        *rewordings,
    ):
        check(
            f"removal: Claude Code itself still words it this way, so the search finds it: {name}",
            name in seen,
        )


def check_denied_ask(check, session):
    """With AskUserQuestion denied in the settings, no text of Claude Code's sends the model to it."""
    tool = "AskUserQuestion"
    load = tool_call("ToolSearch", query="select:EnterPlanMode,ExitPlanMode")
    prompts = ["hello", load, "/loop 2h check the deploy", "/update-config allow npm"]
    for name, deny in (("ask", []), ("ask-denied", [tool])):
        session(
            name,
            prompts,
            # the tool is there only where somebody can answer it
            ["--permission-mode", "plan", "--permission-prompt-tool", "stdio"],
            settings={"permissions": {"deny": deny}},
            permission=lambda r: {"behavior": "allow", "updatedInput": r["input"]},
            model=REMOVAL_MODELS[0],
            flags={"tengu_kairos_cron": True},  # without it there is no loop skill
        )
        # the rules of auto mode quote the person's own deny rules
        sent = requests_text(Api.requests, lambda text: "## Auto mode rules" not in text)
        for part, words in (
            ("plan mode", "Plan mode is active"),
            ("ExitPlanMode", "finished writing your plan to the plan file"),
            ("EnterPlanMode", "When NOT to Use This Tool"),
            ("loop", "## Offer cloud first"),
            ("update-config", "Modify Claude Code configuration"),
        ):
            check(f"{name}: the text of {part} is sent", words in sent)
        check(
            f"{name}: {tool} is {'named nowhere' if deny else 'sent, so the search finds it'}",
            (tool in sent) == (not deny),
        )


def check_unread_files(check, session, root):
    """Whether Edit and Write accept a file that was not read, as the descriptions sent say."""
    outside = root / "outside"
    outside.mkdir()

    def files(cwd):
        for name in ("edit.txt", "write.txt", "changed.txt"):
            (cwd / name).write_text("alpha\nbeta\n")
        for name in ("edit.txt", "write.txt"):
            (outside / name).write_text("alpha\nbeta\n")

    for model, needs_read in (
        *((m, m == OLDER_READ_MODEL) for m in REMOVAL_MODELS),
        ("claude-opus-4-7", False),
        ("claude-sonnet-4-6", False),
    ):
        short = model.removeprefix("claude-")
        cwd = root / f"unread-{short}" / "cwd"
        prompts = []
        for folder in (cwd, outside):
            edit, write = str(folder / "edit.txt"), str(folder / "write.txt")
            prompts += [
                tool_call("Edit", file_path=edit, old_string="beta", new_string="new"),
                tool_call("Write", file_path=write, content="new\n"),
            ]
        changed = str(cwd / "changed.txt")
        prompts += [
            tool_call("Read", file_path=changed),
            f"please RUNTOOL[echo gamma >> {changed}] now",
            tool_call("Write", file_path=changed, content="new\n"),
        ]
        session(
            f"unread-{short}",
            prompts,
            ["--permission-mode", "default", "--permission-prompt-tool", "stdio"],
            permission=lambda r: {"behavior": "allow", "updatedInput": r["input"]},
            prepare=files,
            model=model,
        )
        for name in ("edit.txt", "write.txt"):
            check(
                f"unread {short}: {name} in the working directory is {'refused' if needs_read else 'changed'}",
                ("new" in (cwd / name).read_text()) != needs_read,
            )
            check(
                f"unread {short}: {name} outside it is refused",
                "new" not in (outside / name).read_text(),
            )
        check(
            f"unread {short}: a file changed after the Read is not overwritten",
            (cwd / "changed.txt").read_text() == "alpha\nbeta\ngamma\n",
        )


def check_email(check, session, plugin, root):
    """The account's email address is in no request, and the rest of the context is sent as it was."""
    empty = root / "plugin-empty-list"  # made by check_removal

    def repository(cwd):
        (cwd / "CLAUDE.md").write_text("A project rule.\n")
        # the same commit in every session, so that their git status compares
        who = {
            f"GIT_{role}_{key}": value
            for role in ("AUTHOR", "COMMITTER")
            for key, value in (
                ("NAME", "t"),
                ("EMAIL", "t@example.invalid"),
                ("DATE", "2026-01-01T00:00:00Z"),
            )
        }
        env = {"PATH": "/usr/bin:/bin", "HOME": str(cwd), **who}
        for command in (
            ["init", "-q", "-b", "main"],
            ["commit", "-q", "--allow-empty", "-m", "first"],
        ):
            subprocess.run(["git", *command], cwd=cwd, env=env, check=True)

    def contexts(name):
        """The context blocks of the main session's requests."""
        return {
            text.replace(str(root / name), "")
            for body in Api.requests
            if body.get("tools") and "cc_is_subagent" not in texts(body["system"])[0]
            for message in body["messages"]
            for text in texts(message["content"])
            if CONTEXT_HEAD in text or "A project rule." in text
        }

    agent = "please AGENT[echo from-subagent] now"
    allow = ["--allowedTools", "Bash(echo:*)", "Agent"]
    session("mail-plain", ["hello"], plugin=empty, prepare=repository, account=ACCOUNT)
    plain = contexts("mail-plain")
    check(
        "email: Claude Code itself sends the account's address, so the search finds it",
        any(ACCOUNT_EMAIL in text for text in plain),
    )
    sid = "00000000-0000-4000-8000-000000000003"
    prompts = ["hello", agent, "/compact", "after", "/clear", "again", agent]
    session(
        "mail",
        prompts,
        [*allow, "--session-id", sid],
        prepare=repository,
        account=ACCOUNT,
    )
    sent, bodies = list(Api.raw), list(Api.requests)
    cut = contexts("mail")
    check(
        "email: the session, a subagent, a compaction and a cleared session send requests",
        any("cc_is_subagent" in texts(b["system"])[0] for b in bodies)
        and any(SUMMARY in json.dumps(b["messages"]) for b in bodies)
        and any("again" in texts(m["content"]) for b in bodies for m in b["messages"]),
    )
    session("mail", ["resumed", agent], [*allow, "--resume", sid], account=ACCOUNT)
    check(
        "email: the resumed session sends requests",
        any(
            "resumed" in texts(m["content"])
            for b in Api.requests
            for m in b["messages"]
        ),
    )
    sent += Api.raw
    check(
        "email: the address is in no request",
        sent and not any(ACCOUNT_EMAIL in r for r in sent),
    )
    # without the block, its name and the line below it
    less = {re.sub(r"# userEmail\n[^\n]*\n", "", text) for text in plain}
    check(
        "email: CLAUDE.md and the other context blocks are sent word for word",
        len(plain) == 2 and less <= cut,
    )
    session("mail-bare", ["hello"], account=ACCOUNT)
    check(
        "email: with nothing else to say, the frame of the context is not sent",
        Api.requests
        and not any(CONTEXT_HEAD in r or ACCOUNT_EMAIL in r for r in Api.raw),
    )


def answer_repeats(hooks, body):
    """Have a copy of the plugin answer with this in place of looking for texts that say nothing new."""
    repeats = hooks / "repeats.js"
    text = repeats.read_text()
    start = re.search(r"export async function withoutRepeats\(.*\{\n", text).end()
    repeats.write_text(f"{text[:start]}  {body}\n{text[start:]}")


def check_repeats(check, session, plugin, root):
    """Reminders that say nothing new, or that no person reads, are left out; each stays where it says something."""
    plain, broken = root / "plugin-repeats", root / "plugin-broken-repeats"
    for copy, body in ((plain, "return text;"), (broken, "throw new Error('x');")):
        shutil.copytree(plugin, copy)
        answer_repeats(copy / "hooks", body)
    bash = ["--allowedTools", "Bash"]

    def main_requests():
        return [b for b in Api.requests if b.get("tools")]

    def notes(body, start):
        """The marked texts of a request that start so."""
        return [
            part.split(CLOSE)[0]
            for message in body["messages"]
            for text in texts(message["content"])
            for part in text.split(OPEN)[1:]
            if part.startswith(start)
        ]

    def is_steady(requests):
        """Whether each request starts with all the messages of the one before it."""
        sent = [sent_messages(b) for b in requests]
        return len(sent) > 1 and all(b[: len(a)] == a for a, b in zip(sent, sent[1:]))

    # the folder
    def folders(cwd):
        for name in ("a", "b"):
            (cwd / name).mkdir(exist_ok=True)

    def updates(body):
        return [
            t.removeprefix(FOLDER_UPDATE).split(" ")[0].rsplit("/", 1)[-1]
            for t in notes(body, FOLDER_UPDATE)
        ]

    moves = {
        "cd a": "a",
        "cd ../b && pwd": "b",
        'cd "$(echo ../a)"': "a",  # the command does not say where it leads
        "cd ../b": "b",
        "cd ../a": "a",
        'd="../b"; cd $d': "b",
        "cd ../a/../b/../a && (echo x)": "a",
        "cd /": "cwd",  # the result says that the shell went back
    }
    for name, used in (("folders-plain", plain), ("folders-broken", broken)):
        body = session(name, [steps(*moves)], bash, plugin=used, prepare=folders)
        check(
            f"{name}: without the rule, or when it fails, each move is announced",
            updates(body) == list(moves.values()),
        )
    # moves that the command leaves in doubt: with another outcome the model would read the same
    doubtful = {
        "[ -d a ] && cd a; echo x": "a",
        "false || cd ../b": "b",
        "if [ -d ../a ]; then cd ../a; fi": "a",
        "for d in ../b; do cd $d; done": "b",
        "f() { cd ../a; }; f": "a",
        "cd ../b 2>/dev/null; echo x": "b",
        "cd ../nope 2>/dev/null || cd ../a": "a",
        "{ cd ../b; } 2>/dev/null": "b",
        "cd ../a; [ -d ../b ] && cd ../b; cd ../a": "a",
        "cd .. && (cd a); [ -d b ] && cd b": "b",
        "cd $PWD/../a": "a",
        "echo x | cat; cd ../b": "b",
        "eval 'cd ../a'": "a",
        "cd ../b; [ -d nope ] && exit 0; echo x": "b",
        "cd ../a; [ -d nope ] && exec true; echo x": "a",
        "(cd ../b) & wait; pushd ../b >/dev/null": "b",
    }
    body = session("folders-doubt", [steps(*doubtful)], bash, prepare=folders)
    check(
        "folders: each move that the command leaves in doubt is announced",
        updates(body) == list(doubtful.values()),
    )
    certain = (
        "cd a && false; echo x",
        "cd ../b\n(echo x) & wait",
        "cd ../a; echo x | cat",
    )
    body = session("folders-certain", [steps(*certain)], bash, prepare=folders)
    check("folders: a cd that the command starts with is not", updates(body) == [])
    sid = "00000000-0000-4000-8000-000000000004"
    args = [*bash, "--session-id", sid]
    body = session("folders", [steps(*moves)], args, prepare=folders)
    check(
        "folders: only the move that the command does not tell is announced",
        updates(body) == ["a"],
    )
    check(
        "folders: each request starts with the one before it",
        is_steady(main_requests()),
    )
    session("folders", [steps("cd b")], [*bash, "--resume", sid])
    body = session("folders", ["hello"], [*bash, "--resume", sid])
    check(
        "folders: a resumed session that is no longer in the model's last folder is told so",
        updates(body) == ["a", "cwd"],
    )
    prompts = [steps("cd a"), "/compact", "after", steps("cd ../b"), "/clear", "again"]
    session("folders-new", [*prompts, steps("cd a")], bash, prepare=folders)
    check(
        "folders: after a compaction and /clear the folder stands in the environment, and a told move is left out",
        {
            line.rsplit("/", 1)[-1]
            for b in main_requests()
            for t in notes(b, "# Environment\n")
            for line in t.split("\n")
            if "Primary working directory" in line
        }
        == {"cwd", "a"}
        and not any(updates(b) for b in main_requests()),
    )

    # the note on git stash
    def worktree(cwd):
        git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        for command in (
            ["init", "-q"],
            ["commit", "-q", "--allow-empty", "-m", "first"],
            ["worktree", "add", "-q", "wt"],
        ):
            subprocess.run(
                [*git, *command], cwd=cwd, env={"HOME": str(cwd)}, check=True
            )

    def announced(body):
        return [
            (
                name,
                "This is a git worktree" in t,
                "no longer a git worktree" in t,
                STASH in t,
            )
            for name, t in zip(updates(body), notes(body, FOLDER_UPDATE))
        ]

    moves = ("cd wt", "cd ..", "cd wt")
    enter, leave = ("wt", True, False), ("cwd", False, True)
    body = session("stash-plain", [steps(*moves)], bash, plugin=plain, prepare=worktree)
    check(
        "stash: Claude Code itself sends the note each time",
        announced(body) == [(*enter, True), (*leave, False), (*enter, True)],
    )
    prompts = [steps(*moves), "/compact", steps("cd ..", "cd wt")]
    session("stash", prompts, bash, prepare=worktree)
    before = [b for b in main_requests() if SUMMARY not in json.dumps(b["messages"])]
    check(
        "stash: the note comes once, and that the folder is a worktree each time",
        announced(before[-1]) == [(*enter, True), (*leave, False), (*enter, False)],
    )
    last = main_requests()[-1]
    check(
        "stash: after a compaction it comes once more, with the environment",
        announced(last) == [(*leave, False), (*enter, False)]
        and [STASH in t for t in notes(last, "# Environment\n")] == [True],
    )

    # MCP servers
    told = {
        "one": "Words of one.\n\n## Usage\n\nUse of one.",
        "two": "Words of two.\n\n## Usage\n\nUse of two.",
    }
    files = {name: root / f"instructions-{name}" for name in told}
    script = root / "file_server.py"
    script.write_text(FILE_SERVER)
    config = {
        name: {"command": "/usr/bin/python3", "args": [str(script), str(file)]}
        for name, file in files.items()
    }
    args = [*bash, "--mcp-config", json.dumps({"mcpServers": config})]

    def switch(*names):
        return [
            {"subtype": "mcp_toggle", "serverName": name, "enabled": on}
            for on in (False, True)
            for name in names
        ]

    def reconnect(*names):
        """A turn in which the servers are gone, and one in which they are back."""
        off, on = switch(*names)[: len(names)], switch(*names)[len(names) :]
        return [*off, steps("sleep 1"), *on, steps("sleep 1", "sleep 1"), "next"]

    def counts(body):
        """How often each server's text is sent, and the names in each line on servers that are back."""
        given = notes(body, "# MCP Server") + notes(body, MCP_AGAIN)
        again = [t.split("\n\n")[0].split("\n")[1:] for t in notes(body, MCP_AGAIN)]
        return [sum(t in text for text in given) for t in told.values()], again

    def write(**new):
        for name, text in (told | new).items():
            files[name].write_text(text)

    write()
    body = session(
        "servers-plain", ["hello", *reconnect("one", "two")], args, plugin=plain
    )
    check(
        "servers: Claude Code itself sends the instructions again",
        counts(body) == ([2, 2], []),
    )
    sid = "00000000-0000-4000-8000-000000000005"
    prompts = ["hello", *reconnect("one"), *reconnect("one", "two")]
    body = session("servers", prompts, [*args, "--session-id", sid])
    check(
        "servers: unchanged instructions are not sent again, a line says that they apply",
        counts(body) == ([1, 1], [["one"], ["one", "two"]]),
    )
    check(
        "servers: each request starts with the one before it",
        is_steady(main_requests()),
    )
    prompts = ["resumed", *reconnect("two"), "/compact", "after", *reconnect("one")]
    session("servers", prompts, [*args, "--resume", sid])
    before = [b for b in main_requests() if SUMMARY not in json.dumps(b["messages"])]
    check(
        "servers: nor in a resumed session",
        counts(before[-1]) == ([1, 1], [["one"], ["one", "two"], ["two"]]),
    )
    check(
        "servers: after a compaction they are sent once more, then not again",
        counts(main_requests()[-1]) == ([1, 1], [["one"]]),
    )
    session("servers-clear", ["hello", *reconnect("one"), "/clear", "again"], args)
    check(
        "servers: after /clear they are sent",
        counts(main_requests()[-1]) == ([1, 1], []),
    )
    # the second server's text changes while it is off
    off, on = switch("one", "two")[:2], switch("one", "two")[2:]
    change = f"echo 'Other words.' > {files['two']}"
    prompts = ["hello", *off, steps(change), *on, steps("sleep 1", "sleep 1"), "next"]
    body = session("servers-changed", prompts, args)
    check(
        "servers: changed instructions are sent whole, also next to unchanged ones",
        counts(body) == ([1, 1], [["one"]])
        and sum("## two\nOther words." in t for t in notes(body, MCP_AGAIN)) == 1,
    )

    # nobody reads what an agent that another agent started writes
    tools = root / "paseo-bin"
    tools.mkdir()
    (tools / "paseo").write_text(
        '#!/bin/sh\n[ "$1 $3" = "inspect --json" ] || exit 1\ncase $2 in\n'
        """child) echo '{"ParentAgentId": "x"}' ;;\nroot) echo '{"ParentAgentId": null}' ;;\n*) exit 1 ;;\nesac\n"""
    )
    (tools / "paseo").chmod(0o755)
    path = {"PATH": f"{tools}:/usr/bin:/bin"}
    words = "words that the server sends for it"
    for name, agent, flags, stays in (
        ("child", "child", None, False),
        ("child-server-text", "child", {"tengu_hushed_lark_text": words}, False),
        ("root", "root", None, True),
        ("root-server-text", "root", {"tengu_hushed_lark_text": words}, True),
        ("unknown", "gone", None, True),
        ("no-paseo", None, None, True),
    ):
        env = path | ({"PASEO_AGENT_ID": agent} if agent else {})
        body = session(
            f"silent-{name}",
            [steps(*["echo hi"] * 7)],
            bash,
            flags=flags,
            extra_env=env,
        )
        check(
            f"silent turns, {name}: the reminder is {'sent' if stays else 'left out'}",
            len(notes(body, words if flags else SILENT)) == int(stays),
        )

    # a slow command; for other reminders of the type stands a copy of the plugin that looks for other words
    other = root / "plugin-other-words"
    shutil.copytree(plugin, other)
    repeats = other / "hooks" / "repeats.js"
    repeats.write_text(repeats.read_text().replace(f'"{SLOW}"', '"Other words"'))
    for name, used, sent in (("other-words", other, True), ("rule", plugin, False)):
        prompt = [steps("sleep 17", "echo hi")]
        body = session(
            f"slow-{name}", prompt, bash, plugin=used, model="claude-opus-5-6"
        )
        check(
            f"slow command, {name}: the reminder is {'sent' if sent else 'left out'}",
            len(notes(body, SLOW)) == int(sent),
        )


def sent_messages(body):
    """The messages of a request, block by block and without cache marks."""
    # the newest message is a list for its cache mark, and a plain string later
    return [
        (m["role"], {**b, "cache_control": None})
        for m in body["messages"]
        for b in (
            m["content"]
            if isinstance(m["content"], list)
            else [{"type": "text", "text": m["content"]}]
        )
    ]


def newest_transcript(root, name):
    projects = root / name / "home" / ".claude" / "projects"
    return max(projects.glob("*/*.jsonl"), key=lambda f: f.stat().st_mtime)


def move_back(root, name, minutes):
    """Move what happened in the newest session of a run back in time."""
    path = newest_transcript(root, name)

    def earlier(stamp):
        at = datetime.fromisoformat(stamp[1]) - timedelta(minutes=minutes)
        return f'"timestamp":"{at.isoformat(timespec="milliseconds")}Z"'

    text = path.read_text()
    path.write_text(re.sub(r'"timestamp":"([0-9T:.-]+)Z"', earlier, text))


def short_lived(hooks):
    """Have the plugin take the cache for gone after five seconds."""
    clearing = hooks / "clearing.js"
    end = "?? (await endInTranscript($))"
    text = clearing.read_text().replace(
        "return (await $.session.usage())", "const end = (await $.session.usage())"
    )
    clearing.write_text(text.replace(end + ";", end + ";\n  return end - 3595e3;"))


def resume_late(root, run, sid, plugin, minutes=70):
    """What the wrapper does before it resumes a session, here one that was left alone for so long."""
    move_back(root, run, minutes)
    env = {**os.environ, "HOME": str(root / run / "home")}
    env.pop("CLAUDE_CONFIG_DIR", None)
    script = str(plugin / "before-resume.mjs")
    subprocess.run(["node", script, "-p", "--resume", sid], env=env, check=True)


def check_update(check, session, plugin, root):
    """A session resumed under a changed plugin keeps the texts it was sent: the model's earlier thinking holds only
    while nothing before it changes. After a compaction it gets the new texts."""
    used = root / "plugin-updated"
    script = root / "update_server.py"
    script.write_text(INSTRUCTIONS_SERVER)
    server = {"command": sys.executable, "args": [str(script), str(ARTIFACTS_SERVER)]}
    servers = json.dumps({"mcpServers": {"claude-artifacts": server}})
    args = ["--allowedTools", "Bash", "--mcp-config", servers]

    def install(change=None):
        """Put the plugin in the same folder again, as an update does; `change` makes it another version."""
        shutil.rmtree(used, ignore_errors=True)
        shutil.copytree(plugin, used)
        if change:
            change(used / "hooks")

    def older(hooks):
        """A version that leaves out and shortens less."""
        removed = hooks / "removed.js"
        text = removed.read_text()
        for name in ("SHORTENED", "REPLACED"):
            text = text.replace(f"export const {name} =", f"const {name}_LATER =")
            text += f"\nexport const {name} = [];\n"
        removed.write_text(text)
        answer_repeats(hooks, "return text;")

    def newer(hooks):
        """The same rules in another version."""
        with (hooks / "register.js").open("a") as file:
            file.write("// another version\n")

    def main_requests():
        return [b for b in Api.requests if b.get("tools")]

    def lists(body):
        """The list of skills and the servers' instructions, which the versions word differently."""
        return {
            part.split(CLOSE)[0]
            for message in body["messages"]
            for text in texts(message["content"])
            for part in text.split(OPEN)[1:]
            if "skills are available" in part or part.startswith("# MCP Server")
        }

    prompt = steps(*["echo hi"] * 7, "sleep 17", "echo hi")
    model = {"plugin": used, "model": "claude-opus-5-6"}
    for name, first, second in (
        ("older rules", older, None),
        ("same rules", None, newer),
    ):
        run = f"update-{name.replace(' ', '-')}"
        sid = str(uuid.uuid4())
        install(first)
        session(run, [prompt, "next"], [*args, "--session-id", sid], **model)
        before = main_requests()[-1]
        check(
            f"update, {name}: the session is sent the texts that a version can change",
            len(lists(before)) > 0
            and "# MCP Server" in "".join(lists(before))
            and (SLOW in json.dumps(before["messages"])) == bool(first),
        )
        install(second)
        prompts = ["resumed", "/compact", "after"]
        session(run, prompts, [*args, "--resume", sid], **model)
        resumed, after = main_requests()[0], main_requests()[-1]
        earlier = sent_messages(before)
        check(
            f"update, {name}: resumed under another version, no earlier message changes",
            sent_messages(resumed)[: len(earlier)] == earlier,
        )
        session(f"{run}-new", ["hello", "next"], args, **model)
        new = lists(main_requests()[-1])
        check(
            f"update, {name}: after a compaction it is sent the texts of the new version",
            SUMMARY in json.dumps(after["messages"])
            and lists(after) == new
            and (lists(before) != new) == bool(first),
        )

    def automatic(body):
        """Claude Code's own texts in a request, in order."""
        parts = [t for m in body["messages"] for t in texts(m["content"])]
        return [p.split(CLOSE)[0] for t in parts for p in t.split(OPEN)[1:]]

    def unmarking(hooks):
        """No plugin yet."""
        (hooks / "register.js").write_text("export const register = () => {};\n")

    old_rule, new_rule = "RULE: say heron.", "RULE: say magpie."

    def rule(text):
        return lambda cwd: (cwd / "CLAUDE.md").write_text(text + "\n")

    def alike(body, run):
        """What Claude Code put in a request on its own, whatever the run's name: texts, system prompt and tools."""
        waiting = "The following deferred tools are now available"
        own = automatic(body)
        # a new session is told of some of them one request later
        names = [t.split("\n") for t in own if t.startswith(waiting)]
        own = [t for t in own if not t.startswith(waiting)]
        own.append("\n".join(sorted({line for lines in names for line in lines})))
        parts = [*sorted(own), *texts(body["system"])[1:], body["tools"]]
        return json.dumps(parts).replace(run, "RUN")

    def is_newest(body):
        sent = json.dumps(body["messages"])
        return sent.count(new_rule) == 1 and old_rule not in sent

    # the cache lives an hour with a subscription sign-in only
    model["flags"] = {"x": True}
    install()
    session("refresh-new", ["hello", "next"], args, prepare=rule(new_rule), **model)
    new = main_requests()[-1]
    for name, first in (("older rules", older), ("no plugin", unmarking)):
        run = f"refresh-{name.replace(' ', '-')}"
        sid = str(uuid.uuid4())
        install(first)
        started = [*args, "--session-id", sid]
        session(run, [prompt, "next"], started, prepare=rule(old_rule), **model)
        before = main_requests()[-1]
        install()
        resume_late(root, run, sid, used)
        resumed = [*args, "--resume", sid]
        session(run, ["on", "next"], resumed, prepare=rule(new_rule), **model)
        first_body, second_body = main_requests()
        check(
            f"refresh, {name}: after a long pause the session is sent what a new one is",
            is_newest(second_body)
            and alike(second_body, run) == alike(new, "refresh-new"),
        )
        kept = [
            [b for b in m["content"] if b["type"].startswith("tool_")]
            for body in (before, first_body)
            for m in body["messages"]
            if isinstance(m["content"], list) and "tool_" in json.dumps(m["content"])
        ]
        half = len(kept) // 2
        check(
            f"refresh, {name}: the calls and the prompts stay",
            half > 8
            and [[b["type"] for b in k] for k in kept[:half]]
            == [[b["type"] for b in k] for k in kept[half:]]
            and prompt
            in json.dumps(first_body["messages"], ensure_ascii=False).replace(
                '\\"', '"'
            ),
        )
        earlier = sent_messages(first_body)
        check(
            f"refresh, {name}: it is done once, before the first request",
            sent_messages(second_body)[: len(earlier)] == earlier
            and first_body["system"][1:] == second_body["system"][1:],
        )
        session(run, ["soon"], resumed, prepare=rule(new_rule), **model)
        again = main_requests()[0]
        earlier = sent_messages(second_body)
        check(
            f"refresh, {name}: resumed soon after, nothing changes or comes again",
            sent_messages(again)[: len(earlier)] == earlier
            and is_newest(again)
            and again["tools"] == second_body["tools"],
        )

    def idle():
        yield "hello"
        yield "next"
        (root / "refresh-idle" / "cwd" / "CLAUDE.md").write_text(new_rule + "\n")
        yield "soon"
        time.sleep(7)
        yield "late"
        yield "next"

    install(short_lived)
    session("refresh-idle", idle(), args, prepare=rule(old_rule), **model)
    bodies = main_requests()
    check(
        "refresh, idle: a running session is refreshed once its cache is gone, and not before",
        [is_newest(b) for b in bodies] == [False, False, False, True, True]
        and sent_messages(bodies[4])[: len(sent_messages(bodies[3]))]
        == sent_messages(bodies[3]),
    )


# how each kind of text that is to stand in a conversation once opens, however Claude Code goes on
ONCE = {
    "instructions": r"Codebase and user instructions|Auto-memory is shown|Instruction files were",
    "environment": r"# Environment",
    "model": r"You are powered by",
    "date": r"Today's date is|The date has changed",
    "mode": r"While (?:auto|bypass permissions) mode|## Exited Auto Mode",
    "skills": r"The following skills are available",
    "agents": r"Available agent types|New agent types|The following agent types",
    "tools": r"\d+ deferred tools?|The following (?:deferred )?tools",
    "servers": r"# MCP Server Instructions|The following MCP servers have disc",
}


def check_refreshed(check, session, plugin, root):
    """What a session is told after a long pause is true, and nothing that it has to know is missing."""
    bash = ["--allowedTools", "Bash"]
    # the cache lives an hour with a subscription sign-in only
    late = {"flags": {"x": True}, "model": "claude-opus-5-6"}

    def main_requests():
        return [b for b in Api.requests if b.get("tools")]

    def told(body):
        """Claude Code's texts by kind, in order, those at the end of a tool result among them."""
        found = {kind: [] for kind in ONCE}
        for message in body["messages"]:
            for block in segments_of(message["content"]):
                for text in block.split(OPEN)[1:]:
                    for kind, opening in ONCE.items():
                        if re.match(opening, text):
                            found[kind].append(text.split(CLOSE)[0])
        return found

    def segments_of(content):
        if isinstance(content, str):
            return [content]
        inner = [b["content"] for b in content if b.get("type") == "tool_result"]
        return [*texts(content), *(t for c in inner for t in segments_of(c or ""))]

    def folder(body):
        """The folder that the model was told last."""
        lines = re.findall(
            r" - Primary working directory: ([^\n]+)",
            "\n".join(told(body)["environment"]),
        )
        return re.sub(r" \(was .*\)$", "", lines[-1])

    def write(text):
        return lambda cwd: (cwd / "CLAUDE.md").write_text(text)

    conditional = "mkdir -p q; if true; then cd q; fi; echo 3"
    for name, commands, most in (
        ("a folder told in a text", [conditional], 1),
        # the first text then says the folder of today, and the cd after it another
        ("a folder told by the command", ["mkdir -p q", "cd q"], 2),
        ("a folder gone to and left", [conditional, "if true; then cd ..; fi"], 1),
    ):
        run = f"refreshed-{name.replace(' ', '-')}"
        sid = str(uuid.uuid4())
        started = [*bash, "--session-id", sid]
        ruled = late | {"prepare": write("RULE: say heron.\n")}
        session(run, ["hello", steps(*commands), "next"], started, **ruled)
        for again, count in (("", most), (" twice", 1)):
            resume_late(root, run, sid, plugin)
            session(run, ["on", steps("pwd")], [*bash, "--resume", sid], **ruled)
            bodies = main_requests()
            kinds = [{k: len(v) for k, v in told(b).items() if v} for b in bodies]
            expected = {k: count if k == "environment" else 1 for k in kinds[0]}
            check(
                f"refreshed, {name}: resumed{again}, the folder told last is the right one",
                {folder(b) for b in bodies} == {str(root / run / "cwd")},
            )
            check(
                f"refreshed, {name}: resumed{again}, each kind of text stands there once",
                len(expected) > 6 and all(k == expected for k in kinds),
            )

    def idle(run, *rounds):
        yield "hello"
        yield steps(conditional)
        for text in rounds:
            time.sleep(7)
            write(text)(root / run / "cwd")
            yield "late"
            yield "next"

    quick = root / "plugin-quick"
    shutil.copytree(plugin, quick)
    short_lived(quick / "hooks")
    rules = [f"RULE: say {bird}.\n" for bird in ("heron", "magpie", "stork")]
    for name, options in (
        ("with thinking", late),
        # its requests have no context_management
        (
            "without thinking",
            late
            | {
                "model": "claude-sonnet-5",
                "extra_env": {
                    "MAX_THINKING_TOKENS": "0",
                    "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING": "1",
                },
            },
        ),
    ):
        run = f"refreshed-{name.replace(' ', '-')}"
        script = idle(run, *rules[1:])
        session(run, script, bash, plugin=quick, prepare=write(rules[0]), **options)
        bodies = main_requests()
        sent = [[r for r in rules if r.strip() in json.dumps(b["messages"])] for b in bodies]
        check(
            f"refreshed, {name}: each pause of a running session brings in the changed file",
            sent == [[rules[0]]] * (len(bodies) - 4)
            + [[rules[1]]] * 2
            + [[rules[2]]] * 2
            and all(
                len(told(b)["environment"]) == 1
                and folder(b) == str(root / run / "cwd" / "q")
                for b in bodies[-4:]
            ),
        )

    quoting = (
        f"RULE: say heron.\n\n```\n{OPEN}a text{CLOSE}\n```\n\nLAST RULE: never push.\n"
    )
    sid = str(uuid.uuid4())
    session("quoted", ["hello"], ["--session-id", sid], prepare=write(quoting), **late)
    resume_late(root, "quoted", sid, plugin)
    session("quoted", ["on"], ["--resume", sid], prepare=write(quoting), **late)
    sent = json.dumps(main_requests()[-1]["messages"])
    check(
        "refreshed: an instruction file that quotes the mark stays whole",
        sent.count("say heron") == 1 and sent.count("LAST RULE: never push.") == 1,
    )

    three = "RULE one.\nRULE two: say heron.\nRULE three: say stork.\n"
    two = three.replace("RULE three: say stork.\n", "")
    for name, is_late in (("soon", False), ("soon after a refresh", True)):
        run = f"deleted-{name.replace(' ', '-')}"
        sid = str(uuid.uuid4())
        resumed = ["--resume", sid]
        session(run, ["hello"], ["--session-id", sid], prepare=write(three), **late)
        if is_late:
            resume_late(root, run, sid, plugin)
            session(run, ["on"], resumed, prepare=write(three), **late)
        session(run, ["on"], resumed, prepare=write(two), **late)
        newest = told(main_requests()[-1])["instructions"][-1]
        check(
            f"refreshed: resumed {name}, the model is told that the last line of a file went",
            "RULE two" in newest and "RULE three" not in newest,
        )
        session(run, ["again"], resumed, prepare=write(two), **late)
        check(
            f"refreshed: resumed {name}, and is told once",
            len(told(main_requests()[-1])["instructions"]) == 2,
        )


# --- the checks -------------------------------------------------------------------------------------------
def check_clearing(check, session, plugin, root):
    """After a pause longer than the cache's lifetime, every request has the API clear the same old tool results."""
    # about 11,000 tokens each, so that the last two of these stay
    big = "seq -f 'line %06g of a long output for the test' 1 600"
    work = [steps(*[f"{big} #{i}" for i in range(6)])]
    bash = ["--allowedTools", "Bash(seq:*)", "Bash(echo:*)", "Agent"]
    # the cache lives an hour with a subscription sign-in only
    subscription = {"flags": {"x": True}}

    def transcript(name):
        return newest_transcript(root, name)

    def wait(name, minutes):
        move_back(root, name, minutes)

    def resume(name, prompts, *args, **kw):
        options = [*bash, "--resume", transcript(name).stem, *args]
        session(name, prompts, options, **(subscription | kw))
        return [b for b in Api.requests if b.get("tools")]

    def calls(body):
        """The commands of the calls in a request, in order."""
        return [
            b["input"].get("command", b["name"])
            for m in body["messages"]
            if isinstance(m["content"], list)
            for b in m["content"]
            if b["type"] == "tool_use"
        ]

    def gone(body):
        """The commands whose results the API clears for a request."""
        edits, made = clearing(body), calls(body)
        return made[: len(made) - edits[0]["keep"]["value"]] if edits else []

    old = [f"{big} #{i}" for i in range(4)]
    session("pause", work, bash, **subscription)
    check(
        "clearing: a session without a pause asks for nothing",
        Api.requests and not any(map(clearing, Api.requests)),
    )
    wait("pause", 50)
    check(
        "clearing: nor does one resumed while the cache lives",
        not any(map(clearing, resume("pause", ["hello"]))),
    )
    wait("pause", 70)
    other = "please AGENT[echo from-subagent] now"
    bodies = resume("pause", ["on", steps(f"{big} #6", f"{big} #7"), other])
    sub = [b for b in bodies if "cc_is_subagent" in texts(b["system"])[0]]
    main_bodies = [b for b in bodies if b not in sub]
    check(
        "clearing: after a longer pause each request clears the same results, the newest stay",
        len(main_bodies) > 4 and all(gone(b) == old for b in main_bodies),
    )
    check(
        "clearing: the edit follows the one that Claude Code sends",
        all(
            [e["type"] for e in b["context_management"]["edits"]]
            == ["clear_thinking_20251015", "clear_tool_uses_20250919"]
            for b in main_bodies
        ),
    )
    check("clearing: a subagent clears nothing", sub and not any(map(clearing, sub)))
    bodies = resume("pause", ["soon"])
    check(
        "clearing: a session resumed soon after clears the same",
        bodies and all(gone(b) == old for b in bodies),
    )
    bodies = resume("pause", ["fork"], "--fork-session")
    check("clearing: so does a fork", bodies and all(gone(b) == old for b in bodies))
    wait("pause", 70)
    bodies = resume("pause", ["later", "/compact", "after"])
    check(
        "clearing: the next pause moves the point, and the compaction request keeps to it",
        len(bodies) > 2
        and all(gone(b) == [*old, f"{big} #4", f"{big} #5"] for b in bodies[:-1]),
    )
    check(
        "clearing: nothing is cleared after the compaction",
        SUMMARY in json.dumps(bodies[-1]["messages"]) and not clearing(bodies[-1]),
    )

    quick = root / "plugin-clearing"
    shutil.copytree(plugin, quick)
    short_lived(quick / "hooks")
    at_once = [f"{big} #{i}" for i in range(3)] + ["sleep 8; echo the last of these calls ends after the cache is gone"]
    allowed = ["--allowedTools", "Bash"]
    session(
        "pause-calls",
        [steps(*old), parallel(*at_once), "next"],
        allowed,
        plugin=quick,
        **subscription,
    )
    bodies = [b for b in Api.requests if b.get("tools")]
    check(
        "clearing: results that the model has not seen yet stay",
        [gone(b) for b in bodies[-2:]] == [old, old] and calls(bodies[-2]) == [*old, *at_once],
    )

    session("pause-short", [steps(f"{big} #0", "echo a")], bash, **subscription)
    wait("pause-short", 70)
    check(
        "clearing: nothing is asked for when little would be cleared",
        not any(map(clearing, resume("pause-short", ["on"]))),
    )

    session("pause-key", work, bash)
    wait("pause-key", 70)
    check(
        "clearing: a cache that lives five minutes is left alone",
        not any(map(clearing, resume("pause-key", ["on"], flags=None))),
    )

    session("pause-refused", work, bash, **subscription)
    wait("pause-refused", 70)
    Api.refuses_clearing = True
    bodies = resume("pause-refused", ["on", steps("echo b")])
    check(
        "clearing: a refused request is sent again as it was, and the session goes on without",
        [bool(clearing(b)) for b in bodies] == [True, False, False, False]
        and bodies[0]["messages"] == bodies[1]["messages"],
    )
    wait("pause-refused", 70)
    check(
        "clearing: nor is it tried again after a resume",
        not any(map(clearing, resume("pause-refused", ["on"]))),
    )
    Api.refuses_clearing = False


def main():
    claude, source = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = ThreadingHTTPServer(("127.0.0.1", port), Api)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    checks = []

    def check(what, ok):
        checks.append((what, bool(ok)))

    with tempfile.TemporaryDirectory() as tmp:
        # Claude Code writes tsconfig.json and .claude-plugin/types/ into a plugin directory it loads, so it
        # loads a copy and the source directory stays as it was
        plugin = Path(tmp) / "plugin"
        shutil.copytree(source, plugin)

        def session(name, prompts, args=(), plugin=plugin, **kw):
            return run_session(
                claude, plugin, port, Path(tmp), name, prompts, args, **kw
            )

        check_removal(check, session, plugin, Path(tmp))
        check_email(check, session, plugin, Path(tmp))
        check_denied_ask(check, session)
        check_unread_files(check, session, Path(tmp))
        check_repeats(check, session, plugin, Path(tmp))
        check_update(check, session, plugin, Path(tmp))
        check_refreshed(check, session, plugin, Path(tmp))
        check_clearing(check, session, plugin, Path(tmp))

        prompt = "first prompt @note.txt"
        blocks = user_blocks(session("mention", [prompt]))
        check(
            "mention: the typed prompt is sent unchanged and unmarked", prompt in blocks
        )
        check(
            "mention: the mentioned file's text is marked",
            NOTE in marked_text(blocks)
            and not any(NOTE in p for p in unmarked(blocks)),
        )
        reminders = [b for b in blocks if b.startswith("<system-reminder>")]
        check(
            "mention: reminders are marked",
            reminders
            and all(b.startswith("<system-reminder>\n" + OPEN) for b in reminders),
        )
        check(
            "mention: nothing else in the user turn is unmarked",
            not leftover(blocks, {prompt}),
        )

        denied = "touch made-by-tool && rm -rf ./made-by-tool"
        prompts = [
            "please RUNTOOL[echo tool-output-marker] now",
            f"please RUNTOOL[{denied}] now",
        ]
        body = session("tools", prompts, ["--allowedTools", "Bash(echo:*)"])
        results = result_texts(body)
        output = [r for r in results if "tool-output-marker" in r]
        check(
            "tools: the tool's output is not marked",
            output and not any(OPEN in r for r in output),
        )
        refused = [r for r in results if "tool-output-marker" not in r]
        check(
            "tools: the denial in the default permission mode is marked",
            refused and all(map(is_marked, refused)),
        )
        check(
            "tools: the prompts stay unmarked",
            all(p in user_blocks(body) for p in prompts),
        )

        body = session(
            "dont-ask",
            [f"please RUNTOOL[{denied}] now"],
            ["--permission-mode", "dontAsk"],
        )
        results = result_texts(body)
        check(
            "dont-ask: the denial is marked",
            results and all(is_marked(r) and "denied" in r for r in results),
        )

        # texts Claude Code writes into a tool result when a hook, a deny rule or a path check stops a call;
        # the hook runs as "sh <file>" and answers by the word in the command
        hook = Path(tmp) / "hook.sh"
        hook.write_text(hook_script())
        hooks = [{"type": "command", "command": f"sh {hook}"}]
        settings = {"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": hooks}]}}
        words = [*HOOK_ANSWERS, "exit-plain", "exit-stderr"]
        prompts = [f"please RUNTOOL[touch hook-{w}] now" for w in words] + [
            "please RUNTOOL[touch made-inside] now",
            f"please RUNTOOL[touch {Path(tmp) / 'made-outside'}] now",
            "please RUNTOOL[head -n1 /etc/hostname] now",
            f"please RUNTOOL[{DENIED_COMMAND}] now",
            f"please WRITE[{Path(tmp) / 'engine-texts' / 'cwd' / 'written.txt'}] now",
            # redirections, not with echo, which the deny rule below refuses
            "please RUNTOOL[ls > redirected-inside] now",
            f"please RUNTOOL[ls > {Path(tmp) / 'redirected-outside'}] now",
            "please RUNTOOL[cat < /etc/hostname] now",
            # by its path, so no check of the paths it touches names it
            f"please RUNTOOL[/usr/bin/touch {Path(tmp) / 'made-by-path'}] now",
            "please RUNTOOL[/usr/bin/touch $(pwd)/made-nested] now",
            "please RUNTOOL[eval true] now",
            "please RUNTOOL[for x in made-in-loop; do touch $x; done] now",
            tool_call("Read", file_path=str(hook)),
        ]
        args = ["--permission-mode", "default", "--disallowedTools", "Bash(echo:*)"]
        results = result_blocks(
            session("engine-texts", prompts, args, settings=settings)
        )
        hook_error = "PreToolUse:Bash hook error: "
        check(
            "hook deny: the hook error without a reason is marked",
            all_marked(result_with(results, "Blocked by hook"), hook_error),
        )
        check(
            "hook deny: Claude Code's lead is marked, the hook's reason sent in its own block, unmarked",
            result_with(results, HOOK_REASON) == [marked(hook_error), HOOK_REASON],
        )
        check(
            "hook deny: a reason about something that was not sent or run is sent in its own block, unmarked",
            result_with(results, HOOK_WORDS) == [marked(hook_error), HOOK_WORDS],
        )
        label = f"{hook_error}[sh {hook}]: "
        check(
            "hook exit 2: the hook error without stderr is marked",
            result_with(results, "No stderr output")
            == [marked(label + "No stderr output")],
        )
        check(
            "hook exit 2: Claude Code's lead and label are marked, the hook's stderr sent in its own block, unmarked",
            result_with(results, HOOK_STDERR) == [marked(label), HOOK_STDERR + "\n"],
        )
        check(
            "hook ask: the request for confirmation without a reason is marked",
            all_marked(
                result_with(results, "asked for confirmation"),
                "Hook PreToolUse:Bash asked for confirmation for this tool",
            ),
        )
        check(
            "hook ask: a reason the hook gives is sent alone, unmarked",
            result_with(results, HOOK_ASK_REASON) == [HOOK_ASK_REASON],
        )

        def path_check(what, results, text, start):
            """A path check's sentence, the command name included, reaches the model as one marked block."""
            blocks = result_with(results, text)
            check(what, len(blocks) == 1 and all_marked(blocks, start))

        for where in ("inside", "outside"):
            path_check(
                f"approval: the whole request for a path {where} the working directories is one marked block",
                results,
                f"made-{where}' needs approval. The path is {where}",
                "touch in '",
            )
            path_check(
                f"approval: the whole request for an output redirection {where} the working directories is one marked block",
                results,
                f"redirected-{where}' needs approval. The path is {where}",
                "Output redirection to '",
            )
        path_check(
            "path blocked: the whole refusal of a command is one marked block",
            results,
            "was blocked. For security",
            "head in '/etc/hostname' was blocked.",
        )
        path_check(
            "path blocked: the whole refusal of an input redirection is one marked block",
            results,
            "Input redirection from",
            "Input redirection from '/etc/hostname' was blocked.",
        )
        check(
            "deny rule: the agent's command is sent in its own block as written, unmarked, the rest marked",
            result_with(results, DENIED_COMMAND)
            == [
                marked("Permission to use Bash with command "),
                DENIED_COMMAND,
                marked(" has been denied."),
            ],
        )
        check(
            "write permission: the request for permission to write is marked",
            all_marked(
                result_with(results, "permissions to write"),
                "Claude requested permissions to write to ",
            ),
        )

        check(
            "approval: a refusal that says only that the command requires approval is one marked block",
            result_with(results, APPROVAL) == [marked(APPROVAL)],
        )

        def refusal(what, results, text):
            """The refusal holding `text` reaches the model as one marked block."""
            blocks = result_with(results, text)
            check(
                f"{what} is one marked block",
                len(blocks) == 1 and is_marked(blocks[0]),
            )

        refusal(
            "nested command: the refusal",
            results,
            "A nested command in this command can't be checked before it runs",
        )
        refusal(
            "shell parser: the refusal of 'eval'",
            results,
            "'eval' can run other commands, which can't be checked before it runs",
        )
        refusal(
            "shell parser: the refusal of a variable",
            results,
            "A variable in this command can't be checked before it runs",
        )
        refusal(
            "read permission: the request for permission to read",
            results,
            "Claude requested permissions to read from ",
        )

        block = {"permissions": {"blockReadsOutsideWorkingDirectories": True}}
        prompts = ["please RUNTOOL[head -n1 /etc/hostname] now"]
        args = ["--permission-mode", "default"]
        read_block = result_blocks(session("read-block", prompts, args, settings=block))
        check(
            "read block: the refusal of a command is one marked block",
            read_block == [[marked(READ_BLOCK)]],
        )

        limits = {
            "blockReadsOutsideWorkingDirectories": True,
            "blockWritesOutsideWorkingDirectories": True,
        }
        prompts = [
            tool_call("Read", file_path=str(hook)),
            f"please WRITE[{Path(tmp) / 'written-outside'}] now",
            f"please RUNTOOL[git -C {tmp} status] now",
            "please RUNTOOL[python3 -c 'print(1)'] now",
            "please RUNTOOL[head -n1 /etc/hook-ask-reason] now",
            "please RUNTOOL[eval true hook-ask-reason] now",
        ]
        args = ["--permission-mode", "default"]
        blocked = result_blocks(
            session(
                "blocks", prompts, args, settings={**settings, "permissions": limits}
            )
        )
        for what, text in (
            ("read block: the Read tool's refusal", "setting blocks reads outside"),
            ("write block: the Write tool's refusal", "setting blocks writes outside"),
            ("read block: the refusal of a command that names a path", "git names '"),
            (
                "read block: the refusal of inline code",
                "python3 runs inline code, which cannot be checked",
            ),
        ):
            refusal(what, blocked, text)
        check(
            "read block: the refusal of a command a hook also asked about is one marked block",
            result_with(blocked, READ_BLOCK) == [marked(READ_BLOCK)],
        )
        refusal(
            "read block: the refusal of a command it cannot check that a hook also asked about",
            blocked,
            "'eval' can run other commands",
        )

        rules = {"deny": ["Skill(sk)", "Agent(general-purpose)", "Read(secret.txt)"]}
        prompts = [
            "please RUNSKILL now",
            "please AGENT[true] now",
            tool_call("Read", file_path="secret.txt"),
            tool_call("WebFetch", url="https://example.invalid/", prompt="x"),
            tool_call("Unknown", x=1),
        ]
        args = ["--permission-mode", "default", "--disallowedTools", "WebFetch"]
        denied_tools = result_blocks(
            session("denied-tools", prompts, args, settings={"permissions": rules})
        )
        for what, text in (
            ("a skill", "Skill execution blocked by permission rules"),
            ("an agent type", "' has been denied by permission rule '"),
            ("a file", "File is in a directory that is denied by your permission"),
            ("a whole tool", "No such tool available: WebFetch. "),
        ):
            refusal(f"deny rule: the refusal of {what}", denied_tools, text)
        unknown = result_with(denied_tools, "No such tool available: Unknown")
        check(
            "unknown tool: the error for a tool that does not exist is not marked",
            unknown and unmarked(unknown) == unknown,
        )

        prompts = [f"please RUNTOOL[echo '{t}'] now" for t in (APPROVAL, READ_BLOCK)]
        args = ["--allowedTools", "Bash(echo:*)"]
        quoted = result_blocks(session("quoted-refusals", prompts, args))
        check(
            "quoted refusals: a successful command's output that equals either refusal is not marked",
            quoted == [[APPROVAL], [READ_BLOCK]],
        )

        # with more than five working directories Claude Code cuts the list it quotes short
        added = [Path(tmp) / f"added-{i}" for i in range(5)]
        for directory in added:
            directory.mkdir()
        prompts = [
            f"please RUNTOOL[touch {Path(tmp) / 'made-outside'}] now",
            "please RUNTOOL[head -n1 /etc/hostname] now",
        ]
        args = ["--permission-mode", "default", "--add-dir", *map(str, added)]
        many = result_blocks(session("many-directories", prompts, args))
        for text, start in (
            ("needs approval", "touch in '"),
            ("was blocked", "head in '"),
        ):
            blocks = result_with(many, text)
            check(
                f"many directories: a path check's '{text}' with a cut-short directory list is one marked block",
                len(blocks) == 1
                and all_marked(blocks, start)
                and ", and 1 more" in blocks[0],
            )

        asked = []
        recognized = UNREPRODUCED + LISTED + WORKTREE_PATHS + WORKTREE_KEPT

        def decide(request):
            command = request["input"]["command"]
            if "sdk-message" in command:
                return {"behavior": "deny", "message": SDK_MESSAGE}
            if "sdk-bad-input" in command:
                return {"behavior": "allow", "updatedInput": {"command": 5}}
            if like := re.search(r"sdk-like-(\d+)", command):
                return {"behavior": "deny", "message": LOOKALIKES[int(like.group(1))]}
            if refused := re.search(r"sdk-text-(\d+)", command):
                return {
                    "behavior": "deny",
                    "message": recognized[int(refused.group(1))],
                }
            if "sdk-words" in command:
                return {"behavior": "deny", "message": SDK_WORDS}
            if "sdk-error" in command:
                return "the app broke"
            if command.startswith("/usr/bin/env "):
                asked.append(request.get("decision_reason"))
                return {"behavior": "allow", "updatedInput": request["input"]}
            return {"behavior": "deny"}

        prompts = [f"please RUNTOOL[touch sdk-{w}] now" for w in ("plain", "message")]
        # allowed by the app after Claude Code asked: their output repeats what it asked with
        prompts += [
            f"please RUNTOOL[/usr/bin/env printf '{APPROVAL}'] now",
            f"please RUNTOOL[/usr/bin/env sh -c 'echo {APPROVAL}; exit 1'] now",
        ]
        prompts += [
            f"please RUNTOOL[touch sdk-text-{i}] now" for i in range(len(recognized))
        ]
        prompts += [f"please RUNTOOL[touch sdk-{w}] now" for w in ("words", "error")]
        prompts.append("please RUNTOOL[touch sdk-bad-input] now")
        prompts += [
            f"please RUNTOOL[touch sdk-like-{i}] now" for i in range(len(LOOKALIKES))
        ]
        args = ["--permission-prompt-tool", "stdio", "--permission-mode", "default"]
        sdk = result_blocks(session("sdk-permission", prompts, args, permission=decide))
        check(
            "app permission: the invalid answer without a message is marked",
            all_marked(
                result_with(sdk, "canUseTool"),
                "The canUseTool callback returned an invalid permission result.",
            ),
        )
        check(
            "app permission: a denial message from the app is sent alone, unmarked",
            result_with(sdk, SDK_MESSAGE) == [SDK_MESSAGE],
        )
        check(
            "app permission: the output of an allowed command that repeats the approval request is not marked, successful or failed",
            asked == [APPROVAL, APPROVAL]
            and [APPROVAL] in sdk
            and [f"Exit code 1\n{APPROVAL}"] in sdk,
        )
        check(
            "app permission: a denial in the app's words about what was not sent or saved is sent alone, unmarked",
            result_with(sdk, SDK_WORDS) == [SDK_WORDS],
        )
        refusal(
            "app permission: the refusal of a call when the app answers with an error",
            sdk,
            "Tool permission request failed: ",
        )
        for text in recognized:
            refusal(f"recognized: '{text[:75]}…'", sdk, text)
        for text in LOOKALIKES:
            check(
                f"look-alike: '{text[:75]}' is sent alone, unmarked",
                result_with(sdk, text) == [text],
            )
        refusal(
            "app permission: the refusal of an input the app changed into an invalid one",
            sdk,
            "The permission handler returned updatedInput ",
        )

        # permission prompts answered by an MCP server's tool that gives no decision
        ask = Path(tmp) / "ask.py"
        ask.write_text(PERMISSION_SERVER)
        servers = {"p": {"command": sys.executable, "args": [str(ask), SERVER_ERROR]}}
        prompts = [f"please RUNTOOL[touch ask-{w}] now" for w in ("odd", "error")]
        prompts.append(tool_call("mcp__p__query", q="x"))
        args = ["--permission-mode", "default", "--permission-prompt-tool"]
        args += ["mcp__p__ask", "--mcp-config", json.dumps({"mcpServers": servers})]
        args += ["--allowedTools", "mcp__p__query"]
        tool = result_blocks(session("permission-tool", prompts, args))
        for what, text in (
            ("answers without a decision", "returned an invalid permission result"),
            ("fails", "<tool_use_error>Error calling tool (Bash): "),
        ):
            refusal(
                f"permission tool: the refusal of a call when the tool {what}",
                tool,
                text,
            )
        check(
            "MCP server: its tool's own error in words that notices use too is unmarked",
            # Claude Code can add the tool's input schema on a later line
            "".join(result_with(tool, SERVER_ERROR)).startswith(SERVER_ERROR),
        )

        # a notice someone else quotes, and one that Claude Code sends as a successful result
        quoting = Path(tmp) / "quoting.txt"
        quoting.write_text(QUOTED)
        prompts = [
            f"please RUNTOOL[echo '{QUOTED}'; exit 1] now",
            f"please RUNTOOL[echo '{QUOTED}'] now",
            tool_call("Read", file_path=str(quoting)),
            tool_call("SendMessage", to="bridge:session_x", message="hi", summary="s"),
            tool_call("ListAgents", cursor="x"),
        ]
        args = ["--allowedTools", "Bash,Read,SendMessage,ListAgents"]
        quoted = result_blocks(session("quoted", prompts, args))
        for what, text in (
            ("the output of a failed command", f"Exit code 1\n{QUOTED}"),
            ("the output of a command", QUOTED),
            ("a file that was read", f"1\t{QUOTED}"),
        ):
            check(
                f"quoted notice: {what} that holds a listed notice is not marked",
                [text] in quoted,
            )
        refusal(
            "listed notice: a message refused in a successful result",
            quoted,
            "Cross-machine messaging is unavailable",
        )
        refusal(
            "listed notice: an agent listing refused in a successful result",
            quoted,
            "that cursor is not valid",
        )

        # the hook defers both calls of one reply, and rewrites another into an invalid input
        prompts = [
            "please RUNTOOL[touch hook-bad-input] now",
            "please TWICE[touch hook-defer] now",
            "after the deferred calls",
        ]
        args = ["--permission-mode", "default"]
        notices = result_blocks(session("notices", prompts, args, settings=settings))
        for what, text in (
            (
                "a hook's invalid input",
                "PreToolUse hook for Bash returned updatedInput ",
            ),
            (
                "a deferred call",
                "deferred this call, so Claude Code did not run it",
            ),
            (
                "a second deferred call",
                "deferred this call, but another call",
            ),
        ):
            refusal(f"notices: {what}: the refusal", notices, text)

        # Claude Code refuses a worktree, or keeps one, over its path and the links in it: its own path in the
        # repository, one that a WorktreeCreate hook returns, or the repository's own git folder
        def repository(cwd, worktree=None):
            identity = {
                f"GIT_{who}_{key}": value
                for who in ("AUTHOR", "COMMITTER")
                for key, value in (("NAME", "t"), ("EMAIL", "t@example.invalid"))
            }
            env = {
                "PATH": "/usr/bin:/bin",
                "HOME": str(cwd.parent / "home"),
                **identity,
            }
            add = [["worktree", "add", "-q", str(worktree)]] if worktree else []
            for git in (
                ["init", "-q"],
                ["commit", "-q", "--allow-empty", "-m", "x"],
                *add,
            ):
                subprocess.run(["git", *git], cwd=cwd, env=env, check=True)

        def linked(link, target=None, committed=False):
            """A repository where `link` is a symlink to `target`, or to where `link` itself was moved."""

            def prepare(cwd):
                if committed:
                    repository(cwd)
                else:
                    subprocess.run(["git", "init", "-q"], cwd=cwd, check=True)
                at, to = cwd / link, target
                at.parent.mkdir(parents=True, exist_ok=True)
                if to is None:
                    to = cwd.parent / "moved"
                    if at.exists():
                        at.rename(to)
                    else:
                        to.mkdir()
                at.symlink_to(to)

            return prepare

        def hooked(name, printed):
            """The settings of a WorktreeCreate hook that prints `printed` under the working directory."""
            path = Path(tmp) / name / "cwd" / printed
            hook = {"type": "command", "command": f"echo {shlex.quote(str(path))}"}
            return {"hooks": {"WorktreeCreate": [{"hooks": [hook]}]}}

        enter = tool_call("EnterWorktree", name="x")
        agent = tool_call(
            "Agent",
            description="sub job",
            prompt="say ok",
            subagent_type="general-purpose",
            isolation="worktree",
            run_in_background=False,
        )
        nowhere = linked("link", "/nonexistent")
        for name, prompt, prepare, printed, what, text in (
            (
                "linked-repository",
                enter,
                linked(".claude/worktrees/x", "/nonexistent"),
                None,
                "a symlink in the repository",
                "in the repository is a symlink",
            ),
            (
                "linked-hook",
                enter,
                nowhere,
                "link/x",
                "a hook's path through a symlink",
                "below the checkout root",
            ),
            (
                "dotted-hook",
                enter,
                nowhere,
                "link/../x",
                "a hook's path with dot segments",
                "path with dot segments",
            ),
            (
                "unverified-hook",
                enter,
                nowhere,
                "note.txt/x",
                "a hook's path that cannot be checked",
                "could not be verified",
            ),
            (
                "missing-hook",
                agent,
                nowhere,
                "none",
                "a hook's path that is no folder",
                "that is not a directory",
            ),
            (
                "linked-git",
                enter,
                linked(".git", committed=True),
                None,
                "a symlinked .git",
                "for example a symlinked .git",
            ),
            (
                "linked-registry",
                enter,
                linked(".git/worktrees", committed=True),
                None,
                "a link in git's worktree registry",
                "git could write outside this repository",
            ),
        ):
            body = session(
                name,
                [prompt],
                ["--allowedTools", "EnterWorktree,Agent"],
                prepare=prepare,
                settings=printed and hooked(name, printed),
            )
            refusal(f"worktree: {what}: the refusal", result_blocks(body), text)

        # entering an existing worktree asks first
        def linked_folder(cwd):
            linked(".claude/worktrees")(cwd)
            repository(cwd, cwd / ".claude" / "worktrees" / "x")

        body = session(
            "linked-folder",
            [
                tool_call(
                    "EnterWorktree",
                    path=str(Path(tmp) / "linked-folder/cwd/.claude/worktrees/x"),
                )
            ],
            ["--permission-prompt-tool", "stdio"],
            prepare=linked_folder,
            permission=lambda r: {"behavior": "allow", "updatedInput": r["input"]},
        )
        refusal(
            "worktree: a symlinked worktrees folder: the refusal",
            result_blocks(body),
            "the managed worktrees directory must not be a symlink",
        )

        # a link put into the worktree's path while the session is in it: a successful result says it was kept
        worktrees = Path(tmp) / "swapped" / "cwd" / ".claude" / "worktrees"
        swap = f"mv {worktrees}/x {worktrees}/y && ln -s {worktrees}/y {worktrees}/x"
        body = session(
            "swapped",
            [
                enter,
                f"please RUNTOOL[{swap}] now",
                tool_call("ExitWorktree", action="remove", discard_changes=True),
            ],
            ["--allowedTools", "EnterWorktree,ExitWorktree,Bash"],
            prepare=repository,
        )
        refusal(
            "worktree: a symlink put in its place: the notice that it was kept",
            result_blocks(body),
            "Exited worktree but could not remove it",
        )

        # ExitWorktree refuses to remove a worktree that may hold work, or that is not this session's to remove
        def worktree_of(name):
            return Path(tmp) / name / "cwd" / ".claude" / "worktrees" / "x"

        def before_exit(command):
            """A PreToolUse hook's settings: it runs between ExitWorktree's check of the call and the call."""
            hooks = [{"type": "command", "command": command}]
            return {
                "hooks": {"PreToolUse": [{"matcher": "ExitWorktree", "hooks": hooks}]}
            }

        # the record of another session in the worktree, made from this session's own with a sleep as its process
        other = Path(tmp) / "other_session.py"
        other.write_text(OTHER_SESSION)

        def other_session(name):
            return f"{shlex.quote(sys.executable)} {other} {worktree_of(name)}"

        def exits(name, before=(), action="remove", prompts=(enter,), **kw):
            body = session(
                name,
                [*prompts, *before, tool_call("ExitWorktree", action=action)],
                ["--allowedTools", "EnterWorktree,ExitWorktree,Bash"],
                **{"prepare": repository, **kw},
            )
            return result_blocks(body)

        refusal(
            "worktree removal: the refusal over an uncommitted file",
            exits("uncommitted", ["please RUNTOOL[touch new-file] now"]),
            "Removing will discard this work permanently",
        )
        refusal(
            "worktree removal: the refusal over work that appeared after the check",
            exits(
                "late-file",
                settings=before_exit(f"touch {worktree_of('late-file')}/late"),
            ),
            "it no longer reads clean",
        )

        def existing(cwd):
            repository(cwd, worktree_of("not-owner"))

        refusal(
            "worktree removal: the refusal of a worktree that was entered by its path",
            exits(
                "not-owner",
                prompts=[
                    tool_call("EnterWorktree", path=str(worktree_of("not-owner")))
                ],
                prepare=existing,
            ),
            "This session is not the owner of the worktree",
        )
        refusal(
            "worktree removal: the refusal while another session is in it",
            exits(
                "other-session",
                [f"please RUNTOOL[{other_session('other-session')}] now"],
            ),
            "is running in this worktree",
        )
        refusal(
            "worktree removal: the refusal over a session that came after the check",
            exits("late-session", settings=before_exit(other_session("late-session"))),
            "Worktree not removed, and this session is still in it",
        )
        moved = Path(tmp) / "moved-cwd"
        refusal(
            "worktree removal: the refusal over a working directory that moved after the check",
            exits(
                "moved-cwd",
                settings=before_exit(f"mv {moved}/cwd {moved}/elsewhere"),
            ),
            "The working directory no longer leads where it did",
        )
        refusal(
            "worktree removal: the refusal when the session is in no worktree",
            exits("no-worktree", prompts=()),
            "there is no active EnterWorktree session to exit",
        )

        def plain_folder(cwd):
            repository(cwd)
            (cwd / "plain").mkdir()

        body = session(
            "plain-folder",
            [enter],
            ["--allowedTools", "EnterWorktree"],
            prepare=plain_folder,
            settings=hooked("plain-folder", "plain"),
        )
        refusal(
            "worktree: a hook's folder inside the repository's own tree: the refusal",
            result_blocks(body),
            "git resolves its working tree to",
        )

        # the worktree is removed and the result succeeds, but says its branch was left
        git_dir = Path(tmp) / "linked-ref" / "cwd" / ".git"
        ref = "refs/heads/worktree-x"
        link = f"mv {git_dir}/{ref} {git_dir}/moved && ln -s {git_dir}/moved {git_dir}/{ref}"
        refusal(
            "worktree removal: a linked branch ref: the notice that the branch was not deleted",
            exits("linked-ref", settings=before_exit(link)),
            "was not deleted: git failed",
        )
        blocks = result_with(exits("removed"), "Exited and removed worktree at")
        check(
            "worktree removed as asked: the result is not marked",
            blocks
            and unmarked(blocks) == blocks
            and "was not deleted" not in "".join(blocks),
        )
        kept = exits("kept", action="keep")
        blocks = result_with(kept, "Your work is preserved at")
        check(
            "worktree kept as asked: the result is not marked",
            blocks and unmarked(blocks) == blocks,
        )

        prompts = [
            "please RUNTOOL[touch made-in-plan] now",
            f"please WRITE[{Path(tmp) / 'plan' / 'cwd' / 'written.txt'}] now",
        ]
        plan = result_blocks(session("plan", prompts, ["--permission-mode", "plan"]))
        check(
            "plan mode: the auto mode refusal is marked",
            all_marked(
                result_with(plan, "Auto mode is unavailable"),
                "Auto mode is unavailable: its safety check does not run for this session",
            ),
        )
        refusal(
            "plan mode: the refusal of a file write",
            plan,
            "Cannot write to ",
        )
        check(
            "engine texts: no tool result has a block of only whitespace",
            all(
                b.strip()
                for blocks in results + many + sdk + tool + quoted + notices + plan
                for b in blocks
            ),
        )

        blocks = user_blocks(
            session(
                "compact",
                ["first prompt", "/compact keep the custom note", "after compact"],
            )
        )
        check(
            "compact: the summary is marked",
            SUMMARY in marked_text(blocks)
            and not any(SUMMARY in p for p in unmarked(blocks)),
        )
        check(
            "compact: the pinned header is sent once, unmarked",
            sum(b.count(COMPACT_HEAD) for b in blocks) == 1
            and any(COMPACT_HEAD in p for p in unmarked(blocks)),
        )
        check(
            "compact: the command's output is marked",
            "<local-command-stdout>" in marked_text(blocks),
        )
        typed = "<command-args>keep the custom note</command-args>"
        check(
            "compact: the typed /compact record is unmarked",
            any(typed in p for p in unmarked(blocks)),
        )
        check(
            "compact: the prompt after compaction is unmarked",
            "after compact" in blocks,
        )

        typed = {"sk": "1 sk", "np": "foo bar", "x": "cmdA cmdB"}
        blocks = user_blocks(
            session("typed-skills", [f"/{c} {a}" for c, a in typed.items()])
        )
        records = {
            c: f"<command-message>{c}</command-message>\n<command-name>/{c}</command-name>\n<command-args>{a}</command-args>"
            for c, a in typed.items()
        }
        for c, record in records.items():
            check(
                f"typed skills: the typed record of /{c} is unmarked",
                any(record in p for p in unmarked(blocks)),
            )
        sk = row(blocks, "Step 1 of the skill", " end")
        check(
            "typed skills: in /sk the typed args stay unmarked where the filler put them",
            unmarked(sk)[:1] == ["1 sk"]
            and len(unmarked(sk)) == 2
            and unmarked(sk)[1] in ("1", "sk"),
        )
        check(
            "typed skills: the skill's own text around them is marked, the short arg's characters and its folder included",
            all(
                t in marked_text(sk)
                for t in ("Step 1 of the skill in ", "/skills/sk", " first=", " end")
            ),
        )
        np = row(blocks, "NOPLACEHOLDER body", "foo bar")
        check(
            "typed skills: args Claude Code appends to a skill without placeholders stay unmarked",
            unmarked(np) == ["foo bar"]
            and is_marked(np[-2])
            and np[-2].endswith("ARGUMENTS: " + CLOSE),
        )
        x = row(blocks, "CMDBODY all=", " end")
        check(
            "typed skills: in the custom command /x the typed args stay unmarked, its text is marked",
            unmarked(x)[:1] == ["cmdA cmdB"]
            and len(unmarked(x)) == 2
            and unmarked(x)[1] in ("cmdA", "cmdB")
            and "CMDBODY all=" in marked_text(x),
        )
        values = {v for a in typed.values() for v in (a, *a.split())}
        check(
            "typed skills: no other text is unmarked",
            not leftover(blocks, set(records.values()) | values),
        )

        blocks = user_blocks(session("model-skill", ["please RUNSKILL now"]))
        check(
            "model skill: the skill text with the model's args is marked",
            MODEL_SKILL_ARGS in marked_text(blocks),
        )
        check(
            "model skill: none of the model's args is unmarked",
            not any("modelarg" in p for p in unmarked(blocks)),
        )

        def rejection(name, prompt, reason, sent):
            body, missed = run_rejection(
                claude, plugin, port, Path(tmp), name, prompt, reason, sent
            )
            if missed:
                print(f"{name}: {missed}", file=sys.stderr)
            turn = last_turn(body) if body else []
            result = next(
                (b["content"] for b in turn if b.get("type") == "tool_result"), []
            )
            return texts(result)

        blocks = rejection(
            "rejection", "please RUNTOOL[touch zz] now", REASON, REJECTION_LEAD
        )
        check(
            "rejection: Claude Code's text before the typed reason is marked",
            blocks
            and is_marked(blocks[0])
            and blocks[0].startswith(OPEN + REJECTION_LEAD)
            and blocks[0].endswith("said:\n" + CLOSE),
        )
        check(
            "rejection: the typed reason is sent in its own block, unmarked and as typed",
            REASON in blocks,
        )
        check(
            "rejection: nothing else in the result is unmarked",
            unmarked(blocks) == [REASON],
        )

        blocks = rejection(
            "subagent-rejection", "please AGENT[touch zz] now", None, SUBAGENT_DENIAL
        )
        check(
            "subagent rejection: the denial of a subagent's tool call rejected without a reason is marked",
            blocks
            and all(map(is_marked, blocks))
            and blocks[0].startswith(OPEN + SUBAGENT_DENIAL),
        )
    server.shutdown()

    for what, ok in checks:
        print(("ok    " if ok else "FAIL  ") + what)
    failed = [what for what, ok in checks if not ok]
    if failed:
        sys.exit(f"marking check failed: {len(failed)} of {len(checks)} checks")
    print(f"marking check passed: {len(checks)} checks")


if __name__ == "__main__":
    main()

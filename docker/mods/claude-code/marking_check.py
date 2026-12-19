#!/usr/bin/env python3
"""marking_check.py CLAUDE PLUGIN_DIR

Run a Claude Code binary with the marking plugin against a stand-in Messages API on 127.0.0.1 and check the
request bodies it sends: the text Claude Code adds on its own (reminders, a mentioned file, tool denials,
command output, a compaction summary, skill and command prompts) is marked; the person's prompts, typed
slash commands and the arguments typed after a skill or command are not. Offline, with a scratch HOME and a
dummy key; Claude Code runs as Paseo runs it (stream-json in and out). Needs python3 only. Exits 1 and lists
the failed checks when one fails.
"""

import json
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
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
MODEL_SKILL_ARGS = "modelarg1 modelarg2"
SUMMARY = "fake summary of the conversation"
COMPACT_HEAD = "This session is being continued from a previous conversation"


# --- the stand-in API ------------------------------------------------------------------------------------
def texts(content):
    if isinstance(content, str):
        return [content]
    return [b.get("text", "") for b in content if b.get("type") == "text"]


def sse(blocks, stop):
    events = [
        {
            "type": "message_start",
            "message": {
                "id": "msg_check",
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


def answer(body, n):
    """The scripted reply: a summary for a compaction request, a tool call when the prompt asks for one."""
    # the newest block of the turn: Claude Code may send its environment as a system message after the
    # user turn, and puts a new prompt in the same message as the tool results before it
    turn = [m for m in body["messages"] if m["role"] != "system"][-1]["content"]
    last = turn[-1] if isinstance(turn, list) else {"type": "text", "text": turn}
    if last.get("type") == "tool_result":
        return [{"type": "text", "text": "done"}], "end_turn"
    text = last.get("text", "")
    if (
        "summary" in text.lower()
        and "conversation" in text.lower()
        and "RUNTOOL" not in text
    ):
        return [{"type": "text", "text": f"<summary>{SUMMARY}</summary>"}], "end_turn"
    tool = re.search(r"RUNTOOL\[(.+?)\]", text)
    if body.get("tools") and tool:
        call = {"command": tool.group(1), "description": "run"}
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": "Bash", "input": call}
        ], "tool_use"
    if body.get("tools") and "RUNSKILL" in text:
        call = {"skill": "sk", "args": MODEL_SKILL_ARGS}
        return [
            {"type": "tool_use", "id": f"toolu_{n:04d}", "name": "Skill", "input": call}
        ], "tool_use"
    return [{"type": "text", "text": "ok"}], "end_turn"


class Api(BaseHTTPRequestHandler):
    requests: ClassVar[list] = []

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
        if not self.path.startswith("/v1/messages") or "count_tokens" in self.path:
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"input_tokens": 10}')
            return
        body = json.loads(raw)
        Api.requests.append(body)
        blocks, stop = answer(body, len(Api.requests))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(sse(blocks, stop))


# --- one Claude Code session ------------------------------------------------------------------------------
def run_session(claude, plugin, port, root, name, prompts, args=()):
    """Send each prompt, wait for its result, and return the request bodies of the session."""
    home, cwd = root / name / "home", root / name / "cwd"
    for skill, text in (("sk", SKILL), ("np", NO_PLACEHOLDER)):
        (home / ".claude" / "skills" / skill).mkdir(parents=True)
        (home / ".claude" / "skills" / skill / "SKILL.md").write_text(text)
    (cwd / ".claude" / "commands").mkdir(parents=True)
    (cwd / ".claude" / "commands" / "x.md").write_text(COMMAND)
    (cwd / "note.txt").write_text(NOTE + "\n")
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "CLAUDE_CODE_MAX_RETRIES": "0",
        "ANTHROPIC_API_KEY": "not-a-key",
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}",
        "CLAUDE_CODE_PLUGIN_DIRS": str(plugin),
    }
    command = [
        claude,
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    Api.requests = []
    proc = subprocess.Popen(
        [*command, "--model", MODEL, *args],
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

    threading.Thread(target=read, daemon=True).start()
    for i, prompt in enumerate(prompts, 1):
        message = {
            "type": "user",
            "session_id": "",
            "parent_tool_use_id": None,
            "message": {"role": "user", "content": prompt},
        }
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        deadline = time.monotonic() + 90
        while len(results) < i and time.monotonic() < deadline and proc.poll() is None:
            time.sleep(0.2)
    proc.stdin.close()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    main_requests = [r for r in Api.requests if r.get("tools")]
    return main_requests[-1] if main_requests else {"messages": []}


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


def result_texts(body):
    return [
        "".join(texts(b["content"]))
        for m in body["messages"]
        if m["role"] == "user" and isinstance(m["content"], list)
        for b in m["content"]
        if b.get("type") == "tool_result"
    ]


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


# --- the checks -------------------------------------------------------------------------------------------
def main():
    claude, plugin = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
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

        def session(name, prompts, args=()):
            return run_session(claude, plugin, port, Path(tmp), name, prompts, args)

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
    server.shutdown()

    for what, ok in checks:
        print(("ok    " if ok else "FAIL  ") + what)
    failed = [what for what, ok in checks if not ok]
    if failed:
        sys.exit(f"marking check failed: {len(failed)} of {len(checks)} checks")
    print(f"marking check passed: {len(checks)} checks")


if __name__ == "__main__":
    main()

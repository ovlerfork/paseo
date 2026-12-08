#!/usr/bin/env python3
"""smoke_test.py CLAUDE

Have a patched Claude Code build one real request, offline and without a login, and check that the
text it adds on its own (here: the contents of a mentioned file) is marked and the typed prompt is
not. Needs python3 only.
"""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

PROMPT = "smoke test prompt @note.txt"
NOTE = "smoke-file-note"
MARK = "<claude-code-automatic-text "


def main():
    claude = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory() as tmp:
        home, cwd, raw = (Path(tmp) / name for name in ("home", "cwd", "raw"))
        for path in (home, cwd, raw):
            path.mkdir()
        (cwd / "note.txt").write_text(NOTE)
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(home),
            "DISABLE_AUTOUPDATER": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            "CLAUDE_CODE_MAX_RETRIES": "0",
            "ANTHROPIC_API_KEY": "not-a-key",
            # a closed port: the request is built and logged, never sent
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "OTEL_LOG_RAW_API_BODIES": f"file:{raw}",
        }
        run = subprocess.run(
            [claude, "-p", PROMPT],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
            timeout=600,
        )
        texts = [
            block["text"]
            for body in raw.glob("*.request.json")
            for message in json.loads(body.read_text())["messages"]
            if message["role"] == "user" and isinstance(message["content"], list)
            for block in message["content"]
            if block["type"] == "text"
        ]
    added = [text for text in texts if NOTE in text]
    if PROMPT not in texts or not added or not all(t.startswith(MARK) for t in added):
        sys.exit(
            f"smoke test failed: prompt unchanged: {PROMPT in texts}, added texts: "
            f"{len(added)}, marked: {sum(t.startswith(MARK) for t in added)}; "
            f"claude exited {run.returncode}\n{run.stdout[-2000:]}{run.stderr[-2000:]}"
        )
    print(f"smoke test passed: {len(added)} added text marked, prompt unchanged")


if __name__ == "__main__":
    main()

/**
 * Run by the wrapper before Claude Code, with Claude Code's arguments. Claude Code sends a resumed session's system
 * prompt and tools as its file has them recorded, until the next compaction. When the session's prompt cache is gone the
 * record is set aside, and Claude Code renders and records them anew. The record stays in the file under another name of
 * the same length, so that nothing else in the file moves.
 */
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCacheGone } from "./hooks/clearing.js";

const RECORD = '"attachment":{"type":"prompt_snapshot"';
const SET_ASIDE = '"attachment":{"type":"former_snapshot"';
const SESSION = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

const args = process.argv.slice(2);
const at = args.findIndex((arg) => /^(?:-r|--resume)(?:=|$)/.test(arg));
const id = args[at]?.split("=")[1] ?? args[at + 1];
if (at >= 0 && SESSION.test(id)) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  for (const project of await readdir(projects)) {
    const path = join(projects, project, `${id}.jsonl`);
    if (await stat(path).catch(() => null)) await setAside(path);
  }
}

async function setAside(path) {
  const file = await open(path, "r+");
  try {
    const read = async (_, { offset, length }) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, offset);
      return buffer.toString("utf8", 0, bytesRead);
    };
    const isGone = await isCacheGone({
      session: { info: () => ({ transcriptPath: path }), usage: () => ({}) },
      fs: { stat: () => file.stat(), read },
      clock: { now: () => Date.now() },
    });
    if (!isGone) return;
    const content = await file.readFile();
    for (let i = content.indexOf(RECORD); i >= 0; i = content.indexOf(RECORD, i + 1)) await file.write(SET_ASIDE, i);
  } finally {
    await file.close();
  }
}

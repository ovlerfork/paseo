import { createReadStream } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { MeasuredTokens } from "../../providers/turn-metrics.js";

const FILE_NAME =
  /^rollout-(\d{4}-\d{2}-\d{2})T.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;
/** The ids of related threads are among the first fields of the first line. */
const HEAD_BYTES = 1024;
const HEADS_AT_ONCE = 16;
const READ_BYTES = 256 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The lines that matter say what they are within this many bytes. */
const LINE_KIND_BYTES = 160;

export interface CodexRequest {
  model: string | null;
  serviceTier: string | null;
  tokens: MeasuredTokens;
}

const breakdownSchema = z.object({
  input_tokens: z.number(),
  cached_input_tokens: z.number().default(0),
  cache_write_input_tokens: z.number().default(0),
  output_tokens: z.number(),
});
const lineSchema = z.object({
  timestamp: z.string(),
  type: z.string(),
  payload: z.looseObject({
    type: z.string().optional(),
    id: z.string().optional(),
    turn_id: z.string().optional(),
  }),
});
const tokenCountSchema = z.object({
  info: z.object({ total_token_usage: breakdownSchema, last_token_usage: breakdownSchema }),
});
const settingsSchema = z.object({
  thread_settings: z.object({ service_tier: z.string().nullish() }),
});

/** Codex counts cached tokens as input too. */
export function codexTokens(usage: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}): MeasuredTokens {
  return { ...usage, input: Math.max(0, usage.input - usage.cacheRead - usage.cacheWrite) };
}

export interface CodexRollout {
  file: string;
  /** Requests from this time on do not count. */
  until: string;
}

/** Where Codex keeps its threads, and which one spawned those that began on or after a day. */
export class CodexRolloutIndex {
  private constructor(
    private readonly files: ReadonlyMap<string, string>,
    private readonly children: ReadonlyMap<string, readonly string[]>,
  ) {}

  static async read(codexHome: string, since: Date): Promise<CodexRolloutIndex> {
    // File names have the local date.
    const firstDay = new Date(since.getTime() - DAY_MS).toISOString().slice(0, 10);
    const files = new Map<string, string>();
    const recent = new Map<string, string>();
    const directories = [
      path.join(codexHome, "archived_sessions"),
      ...(await listDays(path.join(codexHome, "sessions"))),
    ];
    for (const directory of directories) {
      for (const name of await list(directory)) {
        const match = FILE_NAME.exec(name);
        if (!match) continue;
        const [, day, threadId] = match;
        files.set(threadId!, path.join(directory, name));
        if (day! >= firstDay) recent.set(threadId!, path.join(directory, name));
      }
    }
    const children = new Map<string, string[]>();
    const remaining = recent.entries();
    const readHeads = async () => {
      for (const [threadId, file] of remaining) {
        const { parentId } = await readRelatedThreads(file);
        if (parentId) children.set(parentId, [...(children.get(parentId) ?? []), threadId]);
      }
    };
    await Promise.all(Array.from({ length: HEADS_AT_ONCE }, readHeads));
    return new CodexRolloutIndex(files, children);
  }

  /**
   * The rollouts of an agent on this thread and of the subagents below it, its own first. A rewind
   * moves an agent to a fork of its thread, so what the original did before the fork is its too.
   */
  async rolloutsOf(threadId: string, until: string): Promise<CodexRollout[]> {
    const threads = new Map<string, string>();
    let end = until;
    for (let own: string | null = threadId; own !== null && !threads.has(own); ) {
      threads.set(own, end);
      const below = [own];
      for (const thread of below) {
        for (const child of this.children.get(thread) ?? []) {
          if (threads.has(child)) continue;
          threads.set(child, end);
          below.push(child);
        }
      }
      const file = this.files.get(own);
      const forkedFrom: string | null = file ? (await readRelatedThreads(file)).forkedFrom : null;
      if (forkedFrom) {
        const forkedAt = new Date(uuidTime(own)).toISOString();
        if (forkedAt < end) end = forkedAt;
      }
      own = forkedFrom;
    }
    return Array.from(threads).flatMap(([thread, threadUntil]) => {
      const file = this.files.get(thread);
      return file ? [{ file, until: threadUntil }] : [];
    });
  }
}

/** Codex files a thread under `sessions/<year>/<month>/<day>`. */
async function listDays(sessions: string): Promise<string[]> {
  const days: string[] = [];
  for (const year of await list(sessions)) {
    for (const month of await list(path.join(sessions, year))) {
      for (const day of await list(path.join(sessions, year, month))) {
        days.push(path.join(sessions, year, month, day));
      }
    }
  }
  return days;
}

/** Empty for a directory that does not exist and for a file. */
async function list(directory: string): Promise<string[]> {
  return readdir(directory).catch(() => []);
}

async function readRelatedThreads(
  file: string,
): Promise<{ parentId: string | null; forkedFrom: string | null }> {
  const handle = await open(file).catch(() => null);
  if (!handle) return { parentId: null, forkedFrom: null };
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    // A fork's second line is the original's.
    const [head = ""] = buffer.toString("latin1", 0, bytesRead).split("\n");
    return {
      parentId: /"parent_thread_id":"([0-9a-f-]{36})"/.exec(head)?.[1] ?? null,
      forkedFrom: /"forked_from_id":"([0-9a-f-]{36})"/.exec(head)?.[1] ?? null,
    };
  } finally {
    await handle.close();
  }
}

/** When a version 7 UUID, as Codex gives threads and turns, was made. */
function uuidTime(uuid: string): number {
  return Number.parseInt(uuid.slice(0, 8) + uuid.slice(9, 13), 16);
}

type RolloutLine = z.infer<typeof lineSchema>;

/**
 * What the lines before a request say about it. The rollout of a forked thread starts with a copy
 * of the original's lines, stamped with the time of the fork. They end where the first turn begins
 * that is not older than the thread. Early Codex versions gave some turns random ids, but never
 * the first of a fork.
 */
class RolloutContext {
  model: string | null = null;
  serviceTier: string | null = null;
  isCopy = false;
  private threadId: string | null = null;

  /** False for a line that is not about the context. */
  observe({ type, payload }: RolloutLine): boolean {
    if (type === "session_meta") {
      // The copy brings the original's own line, after the fork's.
      this.threadId ??= payload.id ?? null;
      this.isCopy ||= typeof payload.forked_from_id === "string";
      return true;
    }
    if (type === "turn_context") {
      if (typeof payload.model === "string") this.model = payload.model;
      return true;
    }
    if (payload.type === "task_started") {
      if (this.isOwnTurn(payload.turn_id)) this.isCopy = false;
      return true;
    }
    if (payload.type === "thread_settings_applied") {
      const settings = settingsSchema.safeParse(payload).data;
      if (settings) this.serviceTier = settings.thread_settings.service_tier ?? null;
      return true;
    }
    return false;
  }

  private isOwnTurn(turnId: string | undefined): boolean {
    if (!this.threadId || turnId?.[14] !== "7") return false;
    return uuidTime(turnId) >= uuidTime(this.threadId);
  }
}

/** The model requests a rollout records with a time in [since, until). */
export async function* readCodexRequests(
  file: string,
  period: { since: string; until: string },
): AsyncGenerator<CodexRequest> {
  const since = Date.parse(period.since);
  const until = Date.parse(period.until);
  const context = new RolloutContext();
  let counted = "";
  for await (const text of readUsageLines(file)) {
    const line = lineSchema.safeParse(parseJson(text)).data;
    if (!line || context.observe(line)) continue;
    const info = tokenCountSchema.safeParse(line.payload).data?.info;
    if (!info) continue;
    // Codex repeats the last count when only the rate limits changed.
    const total = JSON.stringify(info.total_token_usage);
    if (total === counted) continue;
    counted = total;
    const at = Date.parse(line.timestamp);
    if (context.isCopy || at < since || at >= until) continue;
    const last = info.last_token_usage;
    yield {
      model: context.model,
      serviceTier: context.serviceTier,
      tokens: codexTokens({
        input: last.input_tokens,
        cacheRead: last.cached_input_tokens,
        cacheWrite: last.cache_write_input_tokens,
        output: last.output_tokens,
      }),
    };
  }
}

/** Decodes only the lines that say something about usage; most of a rollout is something else. */
async function* readUsageLines(file: string): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  for await (const chunk of createReadStream(file, { highWaterMark: READ_BYTES })) {
    const bytes = chunk as Buffer;
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      parts.push(bytes.subarray(start, end));
      const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      if (isUsageLine(line)) yield line.toString("utf8");
      parts = [];
      start = end + 1;
    }
    parts.push(bytes.subarray(start));
  }
}

function isUsageLine(line: Buffer): boolean {
  const head = line.toString("latin1", 0, LINE_KIND_BYTES);
  return (
    head.includes('"token_count"') ||
    head.includes('"session_meta"') ||
    head.includes('"task_started"') ||
    head.includes('"turn_context"') ||
    head.includes('"thread_settings_applied"')
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

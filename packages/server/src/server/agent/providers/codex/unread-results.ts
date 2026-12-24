import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { z } from "zod";
import type { UnreadOutputNotice } from "../../agent-sdk-types.js";
import { normalizeCommandExecutionCommand } from "./tool-call-mapper.js";

export interface EndedCommand {
  /** The id Codex shows the model as the session id. */
  processId: string;
  command: string;
  exitCode: number;
  /** Only its last three lines that hold text are looked at. */
  output: string;
  startedAtMs: number;
  endedAtMs: number;
}

export interface SubAgentReply {
  agentPath: string;
  text: string;
  endedAtMs: number;
}

interface ToolCall {
  atMs: number;
  /** Null while it runs, also when a script has only handed over its first output. */
  returnedAtMs: number | null;
  name: string;
  input: string;
}

interface ToolResult {
  call: ToolCall;
  atMs: number;
  text: string;
}

const rolloutLineSchema = z.object({ timestamp: z.string(), payload: z.looseObject({}) });
const toolCallSchema = z.object({ call_id: z.string(), name: z.string() });
const toolOutputSchema = z.object({
  call_id: z.string(),
  output: z.union([z.string(), z.array(z.looseObject({ text: z.string().optional() }))]),
});

const TOOL_CALL_INPUTS: ReadonlyMap<unknown, string> = new Map([
  ["function_call", "arguments"],
  ["custom_tool_call", "input"],
]);
const TOOL_OUTPUTS: ReadonlySet<unknown> = new Set([
  "function_call_output",
  "custom_tool_call_output",
]);

const MODEL_OUTPUTS: ReadonlySet<unknown> = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
]);

/** Exits of a command that was stopped: by Codex, Ctrl-C, SIGKILL and SIGTERM. */
const STOPPED_EXIT_CODES: ReadonlySet<number> = new Set([-1, 130, 137, 143]);

// Codex records a tool result and the command's end from different places, so their times can
// be slightly out of order.
const START_SLACK_MS = 1_000;
const SHOWN_SLACK_MS = 200;
const END_SLACK_MS = 500;

/**
 * Picks the background commands whose end the model has not seen, from the tool calls and
 * results Codex recorded in the thread's rollout file. A command counts as read when in doubt.
 * Throws when a tool call or result does not have the shape this reads.
 */
export function findUnreadCommands(
  rolloutLines: Iterable<string>,
  ended: readonly EndedCommand[],
): EndedCommand[] {
  const candidates = ended.filter((command) => !STOPPED_EXIT_CODES.has(command.exitCode));
  if (candidates.length === 0) return [];
  const { calls, results } = readToolUse(rolloutLines);
  return candidates.filter(
    (command) =>
      (wasShownWhileRunning(command, results) || outlivedItsCall(command, calls)) &&
      !wasRead(command, calls, results),
  );
}

function readToolUse(lines: Iterable<string>): { calls: ToolCall[]; results: ToolResult[] } {
  const calls = new Map<string, ToolCall>();
  // A script that is still running hands its result to later `wait` calls for its cell.
  const cells = new Map<string, ToolCall>();
  const results: ToolResult[] = [];
  for (const line of lines) {
    if (!isToolUseLine(line)) continue;
    const { timestamp, payload } = rolloutLineSchema.parse(JSON.parse(line));
    const inputField = TOOL_CALL_INPUTS.get(payload.type);
    if (inputField === undefined && !TOOL_OUTPUTS.has(payload.type)) continue;
    const atMs = Date.parse(timestamp);
    if (Number.isNaN(atMs)) throw new Error("Codex rollout line has no valid time");
    if (inputField !== undefined) {
      const { call_id: callId, name } = toolCallSchema.parse(payload);
      const input = z.string().parse(payload[inputField]);
      calls.set(callId, { atMs, returnedAtMs: null, name, input });
      continue;
    }
    const { call_id: callId, output } = toolOutputSchema.parse(payload);
    const call = calls.get(callId);
    if (!call) continue;
    const text = unescapeText(
      typeof output === "string" ? output : output.map((part) => part.text ?? "").join("\n"),
    );
    results.push({ call, atMs, text });
    const runningCell = /cell ID ([\w-]+)/.exec(text.slice(0, 300))?.[1];
    if (call.name === "exec" && runningCell) {
      cells.set(runningCell, call);
      continue;
    }
    call.returnedAtMs = atMs;
    if (call.name === "wait") {
      const cell = /cell_id\W+([\w-]+)/.exec(call.input)?.[1];
      const script = cell && cells.get(cell);
      if (!script) continue;
      results.push({ call: script, atMs, text });
      if (!runningCell) script.returnedAtMs = atMs;
    }
  }
  return { calls: [...calls.values()], results };
}

/** Most of a rollout is something else, and parsing it all takes much longer. */
function isToolUseLine(line: string): boolean {
  return line.includes('_call"') || line.includes('_call_output"');
}

/** A script prints a tool result as JSON, which escapes the command output inside it. */
function unescapeText(text: string): string {
  return text.replace(/\\([nt"])/g, (_, character: string) => (character === '"' ? '"' : " "));
}

/** Shows that it outlived the call that started it, which then did not return all its output. */
function wasShownWhileRunning(command: EndedCommand, results: readonly ToolResult[]): boolean {
  const id = new RegExp(`(?<!\\w)${escapeRegExp(command.processId)}(?!\\w)`);
  return results.some(
    ({ atMs, text }) =>
      atMs >= command.startedAtMs - START_SLACK_MS &&
      atMs < command.endedAtMs + SHOWN_SLACK_MS &&
      id.test(text),
  );
}

/**
 * A script can leave a command running without printing its session id. The file does not say
 * which call started a command, so every call that ran at that moment must have returned.
 */
function outlivedItsCall(command: EndedCommand, calls: readonly ToolCall[]): boolean {
  const possible = calls.filter(
    ({ atMs, returnedAtMs }) =>
      atMs <= command.startedAtMs && (returnedAtMs === null || returnedAtMs >= command.startedAtMs),
  );
  return (
    possible.length > 0 &&
    possible.every(
      ({ returnedAtMs }) =>
        returnedAtMs !== null && returnedAtMs < command.endedAtMs - END_SLACK_MS,
    )
  );
}

function wasRead(
  command: EndedCommand,
  calls: readonly ToolCall[],
  results: readonly ToolResult[],
): boolean {
  const processId = escapeRegExp(command.processId);
  const id = new RegExp(`(?<!\\d)${processId}(?!\\d)`);
  // A script can print a finished result with its session id; the exit code beside it shows that.
  // The command's own output comes after both and is not looked into.
  const stillRuns = new RegExp(
    `session_id\\W{1,8}${processId}\\b(?!(?:(?!"output")[^{}])*"exit_code":\\s*-?\\d)|session ID ${processId}\\b`,
  );
  const afterEndMs = command.endedAtMs - END_SLACK_MS;
  const readById = results.some(({ call, atMs, text }) => {
    if (atMs < afterEndMs) return false;
    if (id.test(call.input)) return !stillRuns.test(text);
    // The script holds the id in a variable, so this may be the command it read.
    return call.input.includes("write_stdin") && !/session_id\W{1,4}\d/.test(call.input);
  });
  if (readById) return true;

  const ending = lastLines(command.output).join(" ");
  if (
    ending &&
    results.some(
      ({ atMs, text }) =>
        atMs >= command.startedAtMs - START_SLACK_MS && collapseSpace(text).includes(ending),
    )
  ) {
    return true;
  }

  const files = redirectTargets(command.command);
  return calls.some(
    ({ atMs, input }) => atMs >= afterEndMs && files.some((file) => input.includes(file)),
  );
}

function lastLines(output: string): string[] {
  return output.split("\n").map(collapseSpace).filter(Boolean).slice(-3);
}

/** Names of the files a command writes its output to. Short names match too much else. */
function redirectTargets(command: string): string[] {
  const targets = [
    ...command.matchAll(/(?<![0-9&])&?>>?\s*"?([^\s";&|)']+)/g),
    ...command.matchAll(/\btee (?:-a )?"?([^\s";&|]+)/g),
  ];
  return targets
    .map((match) => match[1].split("/").pop() ?? "")
    .filter((fileName) => fileName.length > 4);
}

/**
 * Picks the replies of sub-agents that the model has not seen. Codex records a reply when it
 * adds it to the thread; the model has seen it if any of its own output comes later.
 */
export function findUnreceivedReplies(
  rolloutLines: Iterable<string>,
  replies: readonly SubAgentReply[],
): SubAgentReply[] {
  const recorded = new Set<SubAgentReply>();
  const received = new Set<SubAgentReply>();
  for (const line of rolloutLines) {
    if (!isReplyLine(line)) continue;
    const { timestamp, payload } = rolloutLineSchema.parse(JSON.parse(line));
    if (payload.type === "agent_message") {
      const atMs = Date.parse(timestamp);
      for (const reply of replies) {
        if (reply.agentPath === payload.author && atMs >= reply.endedAtMs - END_SLACK_MS)
          recorded.add(reply);
      }
    } else if (
      MODEL_OUTPUTS.has(payload.type) ||
      (payload.type === "message" && payload.role === "assistant")
    ) {
      for (const reply of recorded) received.add(reply);
    }
  }
  return replies.filter((reply) => !received.has(reply));
}

function isReplyLine(line: string): boolean {
  return (
    line.includes('"agent_message"') ||
    line.includes('_call"') ||
    line.includes('"reasoning"') ||
    line.includes('"assistant"')
  );
}

function collapseSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The wanted lines from the byte offset `start` on. Reads the whole file when it is shorter
 * than that.
 */
async function readRolloutLines(
  rolloutPath: string,
  start: number,
  isWanted: (line: string) => boolean,
): Promise<string[]> {
  const { size } = await stat(rolloutPath);
  const isPart = start > 0 && start <= size;
  const input = createReadStream(rolloutPath, {
    start: isPart ? start - 1 : 0,
    encoding: "utf8",
  });
  const kept: string[] = [];
  let last = "";
  // The first line is the rest of the one that was written when the offset was noted.
  let skip = isPart;
  for await (const line of splitLines(input)) {
    if (skip) {
      skip = false;
      continue;
    }
    last = line;
    if (isWanted(line)) kept.push(line);
  }
  // Codex can be in the middle of writing the last line.
  if (kept.length > 0 && kept[kept.length - 1] === last && !isCompleteJson(last)) kept.pop();
  return kept;
}

/** `readline` also breaks at U+2028 and U+2029, which JSON leaves unescaped inside a string. */
async function* splitLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let parts: string[] = [];
  for await (const chunk of chunks) {
    const [first, ...others] = chunk.split("\n");
    parts.push(first);
    for (const other of others) {
      yield parts.join("");
      parts = [other];
    }
  }
  const rest = parts.join("");
  if (rest) yield rest;
}

function isCompleteJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

const commandItemSchema = z.object({
  processId: z.string(),
  command: z.string(),
  exitCode: z.number(),
  aggregatedOutput: z.string().nullish(),
  startedAtMs: z.number(),
  completedAtMs: z.number(),
});
const replyItemSchema = z.object({
  agentThreadId: z.string(),
  agentPath: z.string(),
  completedAtMs: z.number().nullish(),
});

/** A turn of the root thread. */
interface Turn {
  active: boolean;
  completed: boolean;
  /** Its prompt held nothing but messages from here. */
  isNotice: boolean;
  /** Bytes in the rollout file when it began. Zero when unknown. */
  rolloutSize: number;
}

type Result = {
  /** The turn that started the command, or in which the sub-agent began. */
  startedIn: Turn | null;
} & ({ command: EndedCommand } | { reply: SubAgentReply });

/**
 * Keeps the results of the root thread's background work and finds those the agent never got:
 * output of commands and replies of sub-agents. One that arrives after a completed turn is
 * unread. One that arrives during a turn is looked up in the rollout file once that turn has
 * completed. Each is looked at once.
 */
export class CodexUnreadResults {
  private threadId: string | null = null;
  private turn: Turn | null = null;
  private readonly turns = new Map<string, Turn>();
  private nextPrompt: Pick<Turn, "isNotice" | "rolloutSize"> | null = null;
  private readonly subAgents = new Map<string, { startedIn: Turn | null; reply: string }>();
  private arrivedInTurn: Result[] = [];
  /** Looked up at the end of the next turn that may lead to a message. */
  private waiting: Result[] = [];
  private lookupDue = false;
  /** Arrived after a completed turn, for the next message. */
  private late: Result[] = [];
  /** The last turn, while the results of its lookup are awaited. */
  private lookingUp: Turn | null = null;
  /** What each message that no turn has followed yet is about. */
  private readonly announced = new Map<string, Result[]>();
  /** Commands Paseo is stopping or has stopped, with the result of one that ended meanwhile. */
  private readonly stops = new Map<string, { confirmed: boolean; ended: Result | null }>();

  /** `onLate` is called when `check` has something new to return although no turn ended. */
  constructor(private readonly onLate: () => void) {}

  clear(): void {
    this.threadId = null;
    this.turn = null;
    this.turns.clear();
    this.nextPrompt = null;
    this.subAgents.clear();
    this.arrivedInTurn = [];
    this.waiting = [];
    this.lookupDue = false;
    this.late = [];
    this.lookingUp = null;
    this.announced.clear();
    this.stops.clear();
  }

  promptSubmitted(prompt: Pick<Turn, "isNotice" | "rolloutSize">): void {
    this.nextPrompt = prompt;
  }

  promptSteered(): void {
    if (this.nextPrompt) this.nextPrompt.isNotice = false;
    if (this.turn) this.turn.isNotice = false;
  }

  turnStarted(threadId: string, turnId: string): void {
    if (this.threadId === threadId) {
      this.waiting.push(...this.late);
    } else {
      this.waiting = [];
      this.announced.clear();
    }
    this.threadId = threadId;
    this.turn = {
      active: true,
      completed: false,
      ...(this.nextPrompt ?? { isNotice: false, rolloutSize: 0 }),
    };
    this.turns.set(turnId, this.turn);
    this.nextPrompt = null;
    this.arrivedInTurn = [];
    this.late = [];
    this.lookupDue = false;
  }

  /** A turn that was running when the thread was resumed. Does nothing for a turn seen before. */
  turnRestored(threadId: string, turnId: string, rolloutPath: string | undefined): void {
    if (this.turns.has(turnId)) return;
    this.nextPrompt = { isNotice: false, rolloutSize: 0 };
    this.turnStarted(threadId, turnId);
    const turn = this.turns.get(turnId);
    if (!turn || !rolloutPath) return;
    // If this fails the file is read from its start, and the lookup says why if it cannot be.
    void stat(rolloutPath).then(
      ({ size }) => (turn.rolloutSize = size),
      () => undefined,
    );
  }

  /** What arrived in a turn that was stopped or failed is dropped. */
  turnEnded({ completed }: { completed: boolean }): void {
    if (!this.turn?.active) return;
    this.turn.active = false;
    this.turn.completed = completed;
    if (completed) this.waiting.push(...this.arrivedInTurn);
    this.lookupDue = completed;
    this.arrivedInTurn = [];
  }

  subAgentTurnStarted(threadId: string): void {
    this.subAgents.set(threadId, { startedIn: this.turn, reply: "" });
  }

  subAgentSaid(threadId: string, text: string): void {
    const startedIn = this.subAgents.get(threadId)?.startedIn ?? this.turn;
    this.subAgents.set(threadId, { startedIn, reply: text });
  }

  commandEnded({ id, turnId, item }: { id: string; turnId: string | null; item: unknown }): void {
    const { success, data } = commandItemSchema.safeParse(item);
    if (!success) return;
    const result: Result = {
      startedIn: (turnId && this.turns.get(turnId)) || null,
      command: {
        processId: data.processId,
        command: data.command,
        exitCode: data.exitCode,
        output: lastLines(data.aggregatedOutput ?? "").join("\n"),
        startedAtMs: data.startedAtMs,
        endedAtMs: data.completedAtMs,
      },
    };
    const stop = this.stops.get(id);
    if (!stop) this.arrived(result);
    else if (stop.confirmed) this.stops.delete(id);
    else stop.ended = result;
  }

  replyArrived(item: unknown): void {
    const { success, data } = replyItemSchema.safeParse(item);
    if (!success) return;
    const subAgent = this.subAgents.get(data.agentThreadId);
    this.arrived({
      startedIn: subAgent?.startedIn ?? null,
      reply: {
        agentPath: data.agentPath,
        text: subAgent?.reply ?? "",
        endedAtMs: data.completedAtMs ?? Date.now(),
      },
    });
  }

  /** Call it before Codex is asked, because the command's end can be reported first. */
  stopRequested(id: string): void {
    if (!this.stops.has(id)) this.stops.set(id, { confirmed: false, ended: null });
  }

  /** Nobody waits for the output of a command that was stopped, whatever its exit code. */
  stopAnswered(id: string, stopped: boolean): void {
    const stop = this.stops.get(id);
    if (!stop || stop.confirmed) return;
    if (stopped && !stop.ended) {
      stop.confirmed = true;
      return;
    }
    this.stops.delete(id);
    if (!stopped && stop.ended) this.arrived(stop.ended);
  }

  /** Work started in a turn that only answers a message does not lead to another by itself. */
  private arrived(result: Result): void {
    if (this.turn?.active) {
      this.arrivedInTurn.push(result);
    } else if (!this.turn?.completed || result.startedIn?.isNotice) {
      this.waiting.push(result);
    } else if (!("command" in result) || !STOPPED_EXIT_CODES.has(result.command.exitCode)) {
      this.late.push(result);
      this.onLate();
    }
  }

  /**
   * Another turn has started. `withdraw` returns whether the message was still unsent; what it
   * was about is then looked up at the end of that turn.
   */
  takeBack(withdraw: (messageId: string) => boolean): void {
    for (const [messageId, results] of this.announced) {
      if (withdraw(messageId)) this.waiting.push(...results);
    }
    this.announced.clear();
  }

  /**
   * Null when there is nothing to look at. If another turn starts during the check, its result
   * is dropped and everything waits for that turn's end.
   */
  check(input: {
    readRolloutPath: () => Promise<string | null | undefined>;
    isTurnStarting: () => boolean;
    onSkipped: (reason: unknown) => void;
  }): Promise<UnreadOutputNotice | null> | null {
    const { turn } = this;
    if (!turn || turn.active || this.lookingUp === turn) return null;
    const due = this.lookupDue
      ? this.waiting.filter(({ startedIn }) => !turn.isNotice || !startedIn?.isNotice)
      : [];
    this.lookupDue = false;
    if (due.length === 0 && this.late.length === 0) return null;
    this.lookingUp = turn;
    return this.findUnread(turn, due, input);
  }

  private async findUnread(
    turn: Turn,
    due: readonly Result[],
    { readRolloutPath, isTurnStarting, onSkipped }: Parameters<CodexUnreadResults["check"]>[0],
  ): Promise<UnreadOutputNotice | null> {
    let unread: Result[] = [];
    try {
      if (due.length > 0) unread = await lookUp(await readRolloutPath(), due);
    } catch (error) {
      if (this.turn === turn) onSkipped(error);
    }
    if (this.turn !== turn) return null;
    this.lookingUp = null;
    if (isTurnStarting()) return null;
    this.waiting = this.waiting.filter((result) => !due.includes(result));
    unread.push(...this.late);
    this.late = [];
    if (unread.length === 0) return null;
    const notice = formatNotice(unread);
    this.announced.set(notice.messageId, unread);
    return notice;
  }
}

async function lookUp(
  rolloutPath: string | null | undefined,
  results: readonly Result[],
): Promise<Result[]> {
  if (!rolloutPath) throw new Error("Codex did not report where it records the thread");
  const { commands, replies } = byKind(results);
  const start = Math.min(...results.map(({ startedIn }) => startedIn?.rolloutSize ?? 0));
  const lines = await readRolloutLines(
    rolloutPath,
    start,
    (line) => isToolUseLine(line) || (replies.length > 0 && isReplyLine(line)),
  );
  const unread = new Set<unknown>([
    ...findUnreadCommands(lines, commands),
    ...findUnreceivedReplies(lines, replies),
  ]);
  return results.filter((result) =>
    unread.has("command" in result ? result.command : result.reply),
  );
}

function byKind(results: readonly Result[]) {
  return {
    commands: results.flatMap((result) => ("command" in result ? [result.command] : [])),
    replies: results.flatMap((result) => ("reply" in result ? [result.reply] : [])),
  };
}

const MAX_COMMAND_LENGTH = 120;
/** The replies seen so far stay under 3,000 characters. */
const MAX_REPLY_LENGTH = 10_000;

function formatNotice(unread: readonly Result[]): UnreadOutputNotice {
  const { commands, replies } = byKind(unread);
  const parts = replies.map(({ agentPath, text }) =>
    text.trim()
      ? `Sub-agent ${agentPath} finished. Its reply:\n${shorten(text.trim(), MAX_REPLY_LENGTH)}`
      : `Sub-agent ${agentPath} finished without a reply.`,
  );
  if (commands.length > 0) {
    parts.unshift(
      [
        "These background commands ended and you have not read their output:",
        ...commands.map(({ processId, command, exitCode }) => {
          const text = collapseSpace(normalizeCommandExecutionCommand(command) ?? command);
          return `- session ${processId}, exit code ${exitCode}: ${shorten(text, MAX_COMMAND_LENGTH)}`;
        }),
        "If you still need the output, read it with `write_stdin`: pass the session id and no input. If the session id is unknown, the output is gone.",
      ].join("\n"),
    );
  }
  return { messageId: `unread-output-${randomUUID()}`, text: parts.join("\n\n") };
}

function shorten(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

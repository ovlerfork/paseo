import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
  waitForNextTurnCompletion,
} from "./codex/test-utils/fake-app-server.js";

const ROOT = "thread-1";
const CHILD = "child-thread";

let runningCommands: Array<{ processId: string; command: string }>;
let answerStopRequest: (threadId: string, processId: string) => { terminated: boolean };
let appServer: FakeCodexAppServer;
let session: CodexAppServerAgentSession;

beforeEach(async () => {
  runningCommands = [];
  // Codex answers, then reports the command as failed with exit code -1.
  answerStopRequest = (threadId, processId) => {
    runningCommands = [];
    setImmediate(() => endCommand(threadId, { processId, exitCode: -1 }));
    return { terminated: true };
  };
  appServer = createFakeCodexAppServer({
    "thread/backgroundTerminals/list": (params) => ({
      data: (params as { threadId: string }).threadId === ROOT ? runningCommands : [],
      nextCursor: null,
    }),
    "thread/backgroundTerminals/terminate": (params) => {
      const { threadId, processId } = params as { threadId: string; processId: string };
      return answerStopRequest(threadId, processId);
    },
  });
  session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: "/workspace/project", model: "gpt-5.4" },
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  await startRootTurn();
});

afterEach(async () => {
  await session.close();
  appServer.assertNoErrors();
});

function notify(method: string, params: Record<string, unknown>): void {
  appServer.child.stdout.write(`${JSON.stringify({ method, params })}\n`);
}

function endCommand(
  threadId: string,
  { processId = "1", exitCode = 0 }: { processId?: string; exitCode?: number } = {},
): void {
  notify("item/completed", {
    threadId,
    turnId: "turn-that-started-it",
    item: {
      type: "commandExecution",
      id: `command-${processId}`,
      processId,
      command: "sleep 40",
      status: exitCode === 0 ? "completed" : "failed",
      exitCode,
    },
  });
}

/** Codex sends this when a model request of the turn has ended. */
function reportUsage(threadId: string, turnId: string): void {
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: {} });
}

function endRootModelRequest(): void {
  reportUsage(ROOT, currentRootTurnId());
}

function deliverReplyToRoot(): void {
  const activity = { callId: "reply", threadId: CHILD, agentPath: "/root/child" };
  appServer.beginsSubAgentActivity({ ...activity, kind: "completed" });
  appServer.completesSubAgentActivity({ ...activity, kind: "completed" });
}

let nextTurn = 1;
const currentRootTurnId = () => `root-turn-${nextTurn - 1}`;
async function startRootTurn(): Promise<void> {
  await session.startTurn("hello");
  appServer.startsTurn({ threadId: ROOT, turnId: `root-turn-${nextTurn++}` });
}

async function endRootTurn(
  status: "completed" | "failed" | "interrupted" = "completed",
): Promise<void> {
  const ended = waitForNextTurnCompletion(session);
  appServer.completeTurn({ threadId: ROOT, status });
  await ended;
}

async function runRootTurn(status?: "completed" | "failed" | "interrupted"): Promise<void> {
  await startRootTurn();
  await endRootTurn(status);
}

/** Asks once the notifications and inventory requests under way are through. */
async function mayClose(): Promise<boolean> {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  return session.canStopRuntime();
}

test.each(["completed", "failed"] as const)(
  "a command that ends during a %s turn does not hold",
  async (status) => {
    endCommand(ROOT);
    await endRootTurn(status);
    expect(await mayClose()).toBe(true);
  },
);

test.each(["completed", "failed", "interrupted"] as const)(
  "a reply that no later model request of its %s turn could carry outlasts that turn",
  async (status) => {
    deliverReplyToRoot();
    endRootModelRequest();
    await endRootTurn(status);
    expect(await mayClose()).toBe(false);
    await runRootTurn();
    expect(await mayClose()).toBe(true);
  },
);

test.each(["completed", "interrupted"] as const)(
  "a reply followed by another model request of its %s turn does not hold",
  async (status) => {
    deliverReplyToRoot();
    endRootModelRequest();
    endRootModelRequest();
    await endRootTurn(status);
    expect(await mayClose()).toBe(true);
  },
);

test("a replayed usage event of an earlier turn does not count as a model request", async () => {
  deliverReplyToRoot();
  reportUsage(ROOT, "earlier-turn");
  endRootModelRequest();
  await endRootTurn();
  expect(await mayClose()).toBe(false);
});

test("a compaction restarts the count of model requests after a reply", async () => {
  deliverReplyToRoot();
  endRootModelRequest();
  appServer.startsCompaction({ threadId: ROOT, itemId: "compaction" });
  endRootModelRequest();
  appServer.completesCompaction({ threadId: ROOT, itemId: "compaction" });
  endRootModelRequest();
  await endRootTurn();
  expect(await mayClose()).toBe(false);
});

test.each([0, 3])(
  "a command that exits with %i after its turn holds until the next completed turn",
  async (exitCode) => {
    await endRootTurn();
    endCommand(ROOT, { exitCode });
    expect(await mayClose()).toBe(false);
    await runRootTurn();
    expect(await mayClose()).toBe(true);
  },
);

test.each(["interrupted", "failed"] as const)(
  "a turn that is %s releases nothing",
  async (status) => {
    await endRootTurn();
    endCommand(ROOT);
    deliverReplyToRoot();
    await runRootTurn(status);
    expect(await mayClose()).toBe(false);
  },
);

test("a turn whose prompt a hook rejected releases nothing", async () => {
  await endRootTurn();
  endCommand(ROOT);
  await startRootTurn();
  appServer.completesHook({
    threadId: ROOT,
    turnId: currentRootTurnId(),
    eventName: "userPromptSubmit",
    status: "blocked",
    entries: [],
  });
  await endRootTurn();
  expect(await mayClose()).toBe(false);
});

test("a reply to an idle parent holds until the next completed turn", async () => {
  await endRootTurn();
  deliverReplyToRoot();
  expect(await mayClose()).toBe(false);
  await runRootTurn();
  expect(await mayClose()).toBe(true);
});

test.each([
  { requests: 1, status: "completed", released: false },
  { requests: 2, status: "completed", released: true },
  { requests: 2, status: "interrupted", released: false },
] as const)(
  "a sub-agent's command, $requests root model requests, root turn $status: released $released",
  async ({ requests, status, released }) => {
    appServer.startsSubAgent({ callId: "spawn", threadId: CHILD, agentPath: "/root/child" });
    endCommand(CHILD);
    for (let i = 0; i < requests; i++) endRootModelRequest();
    await endRootTurn(status);
    expect(await mayClose()).toBe(released);
  },
);

test("a sub-agent's own next turn releases its command but not the root's", async () => {
  appServer.startsSubAgent({ callId: "spawn", threadId: CHILD, agentPath: "/root/child" });
  await endRootTurn();
  const runChildTurn = () => {
    appServer.startsTurn({ threadId: CHILD });
    appServer.completeTurn({ threadId: CHILD });
  };
  endCommand(CHILD);
  expect(await mayClose()).toBe(false);
  runChildTurn();
  expect(await mayClose()).toBe(true);
  endCommand(ROOT);
  runChildTurn();
  expect(await mayClose()).toBe(false);
});

async function interruptTurnWithRunningCommand(): Promise<void> {
  appServer.startsTerminalCommand({
    threadId: ROOT,
    turnId: currentRootTurnId(),
    itemId: "command-1",
    processId: "1",
    command: "sleep 40",
  });
  const interrupted = session.interrupt();
  await appServer.waitForRequest("turn/interrupt");
  await endRootTurn("interrupted");
  await interrupted;
  await appServer.waitForRequest("thread/backgroundTerminals/terminate");
}

async function stopListedCommand(): Promise<void> {
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  runningCommands = [{ processId: "1", command: "sleep 40" }];
  await endRootTurn();
  const listed = () => events.findLast((event) => event.type === "background_work")?.items?.[0];
  await vi.waitFor(() => expect(listed()).toBeDefined());
  await session.stopBackgroundWork(listed()!.id);
}

test("a command ended by interrupting its turn does not hold", async () => {
  await interruptTurnWithRunningCommand();
  expect(await mayClose()).toBe(true);
});

test("a background command the user stopped does not hold", async () => {
  await stopListedCommand();
  expect(await mayClose()).toBe(true);
});

test("a stopped command whose end is reported before the stop is confirmed does not hold", async () => {
  answerStopRequest = (threadId, processId) => {
    runningCommands = [];
    endCommand(threadId, { processId, exitCode: -1 });
    return { terminated: true };
  };
  await stopListedCommand();
  expect(await mayClose()).toBe(true);
});

test("a command that ends by itself after a failed stop holds", async () => {
  answerStopRequest = () => ({ terminated: false });
  await expect(stopListedCommand()).rejects.toThrow("was not terminated");
  runningCommands = [];
  expect(await mayClose()).toBe(true);
  endCommand(ROOT);
  expect(await mayClose()).toBe(false);
});

test("a command that outlives a failed stop of its interrupted turn holds when it ends", async () => {
  answerStopRequest = () => ({ terminated: false });
  await interruptTurnWithRunningCommand();
  expect(await mayClose()).toBe(true);
  endCommand(ROOT);
  expect(await mayClose()).toBe(false);
});

test("a disconnect clears what the process held", async () => {
  await endRootTurn();
  endCommand(ROOT);
  expect(await mayClose()).toBe(false);
  const replacement = createFakeCodexAppServer();
  appServer.disconnect();
  await mayClose();
  appServer = replacement;
  await session.connect();
  expect(await mayClose()).toBe(true);
});

test("a command that ends after Codex lost its turn holds", async () => {
  // Codex no longer runs the turn, so it rejects the interrupt and never completes the turn.
  appServer.completeTurn({ threadId: CHILD });
  await session.interrupt();
  endCommand(ROOT);
  expect(await mayClose()).toBe(false);
});

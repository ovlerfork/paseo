import { appendFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { formatAgentMessage } from "../agent-messages/index.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
  waitForNextTurnCompletion,
} from "./codex/test-utils/fake-app-server.js";
import {
  type EndedCommand,
  findUnreadCommands,
  findUnreceivedReplies,
} from "./codex/unread-results.js";

const T0 = Date.parse("2026-01-01T10:00:00.000Z");
const STILL_RUNS = "Process running with session ID 4201";

/** One line of a rollout, `seconds` after the first command started. */
function line(seconds: number, payload: Record<string, unknown>): string {
  const timestamp = new Date(T0 + seconds * 1000).toISOString();
  return JSON.stringify({ timestamp, type: "response_item", payload });
}

let nextCall = 1;
/** A tool call and its result. */
function tool(input: {
  at: number;
  until?: number;
  name?: string;
  args: string;
  result: string;
}): string[] {
  const { at, until = at + 0.1, name = "exec_command", args, result } = input;
  const callId = `call-${nextCall++}`;
  return [
    line(at, { type: "function_call", name, arguments: args, call_id: callId }),
    line(until, { type: "function_call_output", call_id: callId, output: result }),
  ];
}

const start = (id = "4201") =>
  tool({
    at: 0,
    args: '{"cmd":"make check"}',
    result: `Process running with session ID ${id}`,
  });

/** Runs from 0 s to 60 s. */
function command(overrides: Partial<EndedCommand> = {}): EndedCommand {
  return {
    processId: "4201",
    command: "make check",
    exitCode: 0,
    output: "one\ntwo\nthree\nfour\n",
    startedAtMs: T0,
    endedAtMs: T0 + 60_000,
    ...overrides,
  };
}

describe("findUnreadCommands", () => {
  const unreadIds = (lines: string[], ...commands: EndedCommand[]) =>
    findUnreadCommands(lines, commands).map(({ processId }) => processId);

  test("reports a background command that nothing read", () => {
    const poll = tool({
      at: 20,
      name: "write_stdin",
      args: '{"session_id":4201}',
      result: STILL_RUNS,
    });
    const other = tool({ at: 70, args: '{"cmd":"ls"}', result: "README.md" });
    expect(unreadIds([...start(), ...poll, ...other], command())).toEqual(["4201"]);
  });

  test("reports a command that printed nothing", () => {
    expect(unreadIds(start(), command({ output: "", exitCode: 1 }))).toEqual(["4201"]);
  });

  test("ignores a command that ended within its own call", () => {
    const lines = tool({ at: 0, until: 60.1, args: '{"cmd":"make check"}', result: "done" });
    expect(unreadIds(lines, command())).toEqual([]);
  });

  describe("a command whose session id was never shown", () => {
    /** A script that prints only the output. The command starts at 0 s. */
    const script = (result: string, until = 1) =>
      tool({
        at: -0.1,
        until,
        name: "exec",
        args: 'text((await tools.exec_command({ cmd: "make check" })).output)',
        result,
      });
    const wait = (until: number, result: string) =>
      tool({ at: 11, until, name: "wait", args: '{"cell_id":"7"}', result });
    const RUNNING = "Script running with cell ID 7";
    const DONE = "Script completed\n";

    test("is reported when it outlived the call that started it", () => {
      const next = tool({ at: 3, until: 90, name: "exec", args: "sleep", result: DONE });
      expect(unreadIds([...script(DONE), ...next], command())).toEqual(["4201"]);
    });

    test("is reported when it outlived the last wait for its script", () => {
      const lines = [...script(RUNNING, 10), ...wait(20, DONE)];
      expect(unreadIds(lines, command())).toEqual(["4201"]);
    });

    test("is not reported when its output was seen", () => {
      const seen = tool({ at: 70, args: '{"cmd":"cat log"}', result: "two\nthree\nfour" });
      expect(unreadIds([...script(DONE), ...seen], command())).toEqual([]);
    });

    test.each([
      ["its call returned just before its end was recorded", script(DONE, 59.8)],
      ["its script ran other commands after it", script(DONE, 90)],
      ["a wait returned the result of its script", [...script(RUNNING, 10), ...wait(60, DONE)]],
      ["its script was last seen running", [...script(RUNNING, 10), ...wait(20, RUNNING)]],
      ["its call has no result", script(DONE).slice(0, 1)],
      [
        "another script that was running may have started it",
        [
          ...tool({ at: -20, until: -10, name: "exec", args: "make", result: RUNNING }),
          ...script(DONE),
          ...wait(90, DONE),
        ],
      ],
      ["no call was running when it started", tool({ at: 1, args: "{}", result: "ok" })],
    ])("is not reported when %s", (_, lines) => {
      expect(unreadIds(lines, command())).toEqual([]);
    });
  });

  test.each([-1, 130, 137, 143])("ignores a command that was stopped (exit %s)", (exitCode) => {
    expect(unreadIds(start(), command({ exitCode }))).toEqual([]);
  });

  test("a call with its id after the end reads it", () => {
    const read = tool({
      at: 70,
      name: "write_stdin",
      args: '{"session_id":4201}',
      result: "Process exited with code 0",
    });
    expect(unreadIds([...start(), ...read], command())).toEqual([]);
  });

  test("a poll that began before the end and returned at the end reads it", () => {
    const read = tool({
      at: 30,
      until: 60,
      name: "write_stdin",
      args: '{"session_id":4201}',
      result: "Process exited with code 0",
    });
    expect(unreadIds([...start(), ...read], command())).toEqual([]);
  });

  test("a call for another id does not read it", () => {
    const read = tool({
      at: 70,
      name: "write_stdin",
      args: '{"session_id":14201}',
      result: "Process exited with code 0",
    });
    expect(unreadIds([...start(), ...read], command())).toEqual(["4201"]);
  });

  /** A tool result as a script prints it, with the session id spread in front. */
  const printed = (result: Record<string, unknown>) =>
    JSON.stringify({ session_id: 4201, chunk_id: "a1", wall_time_seconds: 0, ...result });
  const scriptPoll = (result: string) =>
    tool({
      at: 70,
      name: "exec",
      args: "await tools.write_stdin({ session_id: 4201 })",
      result,
    });

  test("a finished result printed with its session id reads it", () => {
    const read = scriptPoll(printed({ exit_code: 0, output: "ok" }));
    expect(unreadIds([...start(), ...read], command())).toEqual([]);
  });

  test("a poll that shows it still running does not read it", () => {
    const running = printed({ output: 'last run: {"exit_code":0}' });
    const finishedOther = JSON.stringify({ chunk_id: "a2", exit_code: 0, output: "ok" });
    const poll = scriptPoll(`${running}\n${finishedOther}`);
    expect(unreadIds([...start(), ...poll], command())).toEqual(["4201"]);
  });

  test("a script that holds the id in a variable reads it", () => {
    const script = tool({
      at: 70,
      name: "exec",
      args: "await tools.write_stdin({ session_id: running.id })",
      result: "ok",
    });
    expect(unreadIds([...start(), ...script], command())).toEqual([]);
  });

  test("a script that is still running reads it once a later wait returns", () => {
    const script = tool({
      at: 40,
      name: "exec",
      args: "await tools.write_stdin({ session_id: 4201 })",
      result: "Script running with cell ID 7",
    });
    const wait = tool({ at: 65, name: "wait", args: '{"cell_id":"7"}', result: "ok" });
    expect(unreadIds([...start(), ...script], command())).toEqual(["4201"]);
    expect(unreadIds([...start(), ...script, ...wait], command())).toEqual([]);
  });

  test("seeing the end of its output in another result reads it", () => {
    const seen = tool({
      at: 70,
      args: '{"cmd":"cat log"}',
      result: '{"output":"two\\nthree\\nfour\\n"}',
    });
    const partly = tool({ at: 70, args: '{"cmd":"cat log"}', result: "one\ntwo\nthree" });
    expect(unreadIds([...start(), ...seen], command())).toEqual([]);
    expect(unreadIds([...start(), ...partly], command())).toEqual(["4201"]);
  });

  test.each(["make > /tmp/build.log 2>&1", "make &> build.log", "make | tee -a out/build.log"])(
    "naming the file it wrote to reads it: %s",
    (text) => {
      const redirected = command({ command: text, output: "" });
      const named = tool({ at: 70, args: '{"cmd":"tail build.log"}', result: "ok" });
      const namedEarlier = tool({ at: 30, args: '{"cmd":"tail build.log"}', result: "ok" });
      expect(unreadIds([...start(), ...named], redirected)).toEqual([]);
      expect(unreadIds([...start(), ...namedEarlier], redirected)).toEqual(["4201"]);
    },
  );

  test("tells several commands apart", () => {
    const read = tool({
      at: 70,
      name: "write_stdin",
      args: '{"session_id":4201}',
      result: "Process exited with code 0",
    });
    const second = command({ processId: "4302", output: "" });
    expect(unreadIds([...start(), ...start("4302"), ...read], command(), second)).toEqual(["4302"]);
  });

  test("throws on a tool result it cannot read", () => {
    const changed = line(1, { type: "function_call_output", call_id: "x", output: { body: 1 } });
    expect(() => unreadIds([...start(), changed], command())).toThrow();
  });
});

/** Codex adds a sub-agent's reply to the thread. */
const recordReply = (at: number, author = "/root/child") =>
  line(at, { type: "agent_message", author, recipient: "/root", content: [] });
const answer = (at: number) => line(at, { type: "message", role: "assistant", content: [] });

describe("findUnreceivedReplies", () => {
  const reply = { agentPath: "/root/child", text: "Done.", endedAtMs: T0 + 60_000 };

  test.each([
    ["was never recorded", [answer(61)], false],
    ["was recorded after the answer", [answer(61), recordReply(62)], false],
    ["was recorded before the answer", [recordReply(61), answer(62)], true],
    ["was recorded before a tool call", [recordReply(61), ...start()], true],
    ["is not the recorded one of another agent", [recordReply(61, "/root/x"), answer(62)], false],
    ["is not the recorded earlier one", [recordReply(30), answer(62)], false],
    [
      "was recorded after the answer, whose text the client was shown",
      [recordReply(61), line(62, { type: "agent_message", message: "Bye." })],
      false,
    ],
  ])("a reply that %s", (_, lines, received) => {
    expect(findUnreceivedReplies(lines, [reply])).toEqual(received ? [] : [reply]);
  });
});

describe("a Codex session", () => {
  const ROOT = "thread-1";
  const CHILD = "child-thread";
  /** The end of an earlier turn. Reading it would fail. */
  const EARLIER = 'not JSON: "function_call"\n';
  let home: string;
  let rolloutPath: string | null;
  let threadRead: () => unknown;
  let runningCommands: Array<{ processId: string; command: string }>;
  let answerStopRequest: () => { terminated: boolean };
  let appServer: FakeCodexAppServer;
  let session: CodexAppServerAgentSession;
  let events: AgentStreamEvent[];
  let nextTurn: number;

  beforeEach(async () => {
    home = await createTempDir("codex-unread-");
    rolloutPath = join(home, "rollout.jsonl");
    await writeFile(rolloutPath, EARLIER);
    threadRead = () => ({ thread: { id: ROOT, path: rolloutPath } });
    runningCommands = [];
    answerStopRequest = () => ({ terminated: true });
    nextTurn = 1;
    appServer = createFakeCodexAppServer({
      "thread/start": () => ({ thread: { id: ROOT, path: rolloutPath } }),
      "thread/read": () => threadRead(),
      "thread/backgroundTerminals/list": () => ({ data: runningCommands, nextCursor: null }),
      "thread/backgroundTerminals/terminate": () => {
        const response = answerStopRequest();
        if (response.terminated) runningCommands = [];
        return response;
      },
    });
    session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: "/workspace/project", model: "gpt-5.4" },
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    events = [];
    session.subscribe((event) => events.push(event));
    await startTurn();
    await record(start());
  });

  afterEach(async () => {
    vi.useRealTimers();
    await session.close();
    appServer.assertNoErrors();
    await removeTempDir(home);
  });

  const record = (lines: string[]) => appendFile(rolloutPath!, `${lines.join("\n")}\n`);

  async function startTurn(prompt = "hello"): Promise<void> {
    await session.startTurn(prompt);
    appServer.startsTurn({ threadId: ROOT, turnId: `turn-${nextTurn++}` });
  }

  async function endTurn(status: "completed" | "failed" | "interrupted" = "completed") {
    const ended = waitForNextTurnCompletion(session);
    appServer.completeTurn({ threadId: ROOT, status });
    await ended;
  }

  function endCommand({
    threadId = ROOT,
    startedIn = "turn-1",
    exitCode = 0,
    output = "one\ntwo\nthree\nfour\n",
  } = {}): void {
    runningCommands = [];
    const params = {
      threadId,
      turnId: startedIn,
      item: {
        type: "commandExecution",
        id: "command",
        processId: "4201",
        command: "/bin/bash -lc 'make check'",
        status: exitCode === 0 ? "completed" : "failed",
        exitCode,
        aggregatedOutput: output,
        startedAtMs: T0,
        completedAtMs: T0 + 60_000,
      },
    };
    appServer.child.stdout.write(`${JSON.stringify({ method: "item/completed", params })}\n`);
  }

  const activity = { callId: "spawn", threadId: CHILD, agentPath: "/root/child" };
  function startSubAgent(): void {
    appServer.startsSubAgent(activity);
    appServer.startsTurn({ threadId: CHILD, turnId: "child-turn" });
  }
  function endSubAgent(text: string): void {
    appServer.says({ threadId: CHILD, itemId: "reply", text });
    appServer.completesSubAgentActivity({ ...activity, callId: "end", kind: "completed" });
    appServer.completeTurn({ threadId: CHILD });
  }

  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const check = async () => (await session.checkUnreadOutput()) ?? null;
  const lateEvents = () => events.filter(({ type }) => type === "unread_output").length;
  const takeBack = ({ withdrawn }: { withdrawn: boolean }) =>
    session.takeBackUnreadOutput(() => withdrawn);
  const noticePrompt = () =>
    formatAgentMessage({
      id: "notice",
      source: { kind: "unread-command-output" },
      text: "unread",
    });

  test("tells about an unread command once, without its output", async () => {
    endCommand({ exitCode: 2 });
    await endTurn();
    expect(lateEvents()).toBe(0);
    const notice = await check();
    expect(notice?.text).toContain("- session 4201, exit code 2: make check\n");
    expect(notice?.text).toContain("write_stdin");
    expect(notice?.text).not.toContain("three");
    expect(await check()).toBeNull();

    await startTurn();
    await endTurn();
    expect(await check()).toBeNull();
  });

  test.each([{ exitCode: 0 }, { exitCode: 2 }, { exitCode: 0, output: "" }])(
    "tells about a command that ends after its turn: %o",
    async (ending) => {
      runningCommands = [{ processId: "4201", command: "make check" }];
      await endTurn();
      expect(await check()).toBeNull();
      const lastCount = () =>
        events.findLast((event) => event.type === "background_work")?.items?.length;
      await vi.waitFor(() => expect(lastCount()).toBe(1));

      events = [];
      endCommand(ending);
      await vi.waitFor(() => expect(lastCount()).toBe(0));
      // Whoever counts the agent's commands must hear of the output first.
      expect(events[0]?.type).toBe("unread_output");
      expect((await check())?.text).toContain(`session 4201, exit code ${ending.exitCode}:`);
      expect(lateEvents()).toBe(1);
      expect(await session.canStopRuntime()).toBe(true);
      expect(await check()).toBeNull();
    },
  );

  test("passes on the reply of a sub-agent that ends after the turn", async () => {
    startSubAgent();
    await endTurn();
    expect(await check()).toBeNull();
    endSubAgent("All 12 files are fine.\nNothing to do.");
    await settle();
    expect(lateEvents()).toBe(1);
    const notice = await check();
    expect(notice?.text).toContain("/root/child");
    expect(notice?.text).toContain("All 12 files are fine.\nNothing to do.");
    expect(notice?.text).not.toContain("write_stdin");
    expect(await session.canStopRuntime()).toBe(true);
    expect(await check()).toBeNull();
  });

  test.each([
    { when: "after the final answer", lines: [answer(61), recordReply(62)], isUnread: true },
    { when: "before more work", lines: [recordReply(61), answer(62)], isUnread: false },
  ])("a reply that Codex adds during the turn $when", async ({ lines, isUnread }) => {
    startSubAgent();
    appServer.says({ threadId: CHILD, itemId: "reply", text: "All fine." });
    const params = {
      threadId: ROOT,
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "end",
        kind: "completed",
        agentThreadId: CHILD,
        agentPath: "/root/child",
        completedAtMs: T0 + 60_000,
      },
    };
    appServer.child.stdout.write(`${JSON.stringify({ method: "item/completed", params })}\n`);
    await record(lines);
    await endTurn();
    const notice = await check();
    if (isUnread) expect(notice?.text).toContain("All fine.");
    else expect(notice).toBeNull();
    expect(lateEvents()).toBe(0);
  });

  test.each(["\u2028", "\u2029"])("looks things up past a tool result with %j", async (mark) => {
    await record(tool({ at: 20, args: '{"cmd":"cat notes"}', result: `first${mark}second` }));
    endCommand();
    await endTurn();
    expect((await check())?.text).toContain("session 4201");
  });

  test("does not look for a sub-agent's command", async () => {
    endCommand({ threadId: "child-thread" });
    await endTurn();
    expect(session.checkUnreadOutput()).toBeNull();
    endCommand({ threadId: "child-thread" });
    await settle();
    expect(session.checkUnreadOutput()).toBeNull();
  });

  test.each(["interrupted", "failed"] as const)("drops what ended in a %s turn", async (status) => {
    endCommand();
    await endTurn(status);
    expect(await check()).toBeNull();
    await startTurn();
    await endTurn();
    expect(await check()).toBeNull();
  });

  test.each(["interrupted", "failed"] as const)(
    "what arrives after a %s turn waits for the next turn's end",
    async (status) => {
      await endTurn(status);
      endCommand();
      await settle();
      expect(lateEvents()).toBe(0);
      expect(await check()).toBeNull();
      expect(await session.canStopRuntime()).toBe(true);
      await startTurn();
      await endTurn();
      expect((await check())?.text).toContain("session 4201");
    },
  );

  describe("a command that Paseo stops", () => {
    async function stopCommand(): Promise<string> {
      runningCommands = [{ processId: "4201", command: "make check" }];
      await endTurn();
      const listed = () => events.findLast((event) => event.type === "background_work")?.items?.[0];
      await vi.waitFor(() => expect(listed()).toBeDefined());
      const { id } = listed()!;
      await session.stopBackgroundWork(id);
      return id;
    }

    test.each([0, 1, -1])("is not announced when it then exits with %i", async (exitCode) => {
      await stopCommand();
      endCommand({ exitCode });
      await settle();
      expect(lateEvents()).toBe(0);
      expect(await check()).toBeNull();
    });

    test("is not announced when its end is reported before the stop is confirmed", async () => {
      answerStopRequest = () => {
        endCommand();
        return { terminated: true };
      };
      await stopCommand();
      expect(lateEvents()).toBe(0);
      expect(await check()).toBeNull();
    });

    test("is not announced when a second stop finds it gone", async () => {
      const id = await stopCommand();
      await expect(session.stopBackgroundWork(id)).rejects.toThrow("no longer available");
      endCommand({ exitCode: 1 });
      await settle();
      expect(lateEvents()).toBe(0);
      expect(await check()).toBeNull();
    });

    test("is announced when it had ended by itself", async () => {
      answerStopRequest = () => {
        endCommand();
        return { terminated: false };
      };
      await expect(stopCommand()).rejects.toThrow("was not terminated");
      expect(lateEvents()).toBe(1);
      expect((await check())?.text).toContain("session 4201");
    });

    test("with its turn is not announced after the next turn either", async () => {
      appServer.startsTerminalCommand({
        threadId: ROOT,
        turnId: "turn-1",
        itemId: "command",
        processId: "4201",
        command: "make check",
      });
      const interrupted = session.interrupt();
      await appServer.waitForRequest("turn/interrupt");
      await endTurn("interrupted");
      await interrupted;
      await appServer.waitForRequest("thread/backgroundTerminals/terminate");
      endCommand({ exitCode: 0 });
      await settle();
      await startTurn();
      await endTurn();
      expect(await check()).toBeNull();
    });
  });

  test("work started in a turn that only answers a notice does not lead to another one", async () => {
    await endTurn();
    await startTurn(noticePrompt());
    startSubAgent();
    await record(start());
    endCommand({ startedIn: "turn-2" });
    await endTurn();
    expect(await check()).toBeNull();
    endSubAgent("All fine.");
    await settle();
    expect(lateEvents()).toBe(0);
    expect(await check()).toBeNull();

    await startTurn();
    await endTurn();
    const text = (await check())?.text;
    expect(text).toContain("session 4201");
    expect(text).toContain("All fine.");
  });

  test("tells about earlier work that ends in a turn that only answers a notice", async () => {
    await endTurn();
    await startTurn(noticePrompt());
    endCommand({ startedIn: "turn-1" });
    await endTurn();
    expect((await check())?.text).toContain("session 4201");
  });

  test("a turn that starts during the check defers the notice to its own end", async () => {
    endCommand();
    await endTurn();
    const pending = check();
    await startTurn();
    expect(await pending).toBeNull();
    await endTurn();
    expect((await check())?.text).toContain("session 4201");
  });

  describe("when another turn starts before the notice is sent", () => {
    beforeEach(async () => {
      await endTurn();
      endCommand();
      await settle();
      expect(await check()).not.toBeNull();
      await startTurn();
    });

    test("sends it after that turn if the result is still unread", async () => {
      takeBack({ withdrawn: true });
      await endTurn();
      expect((await check())?.text).toContain("session 4201");
    });

    test("does not send it if that turn read the result", async () => {
      takeBack({ withdrawn: true });
      const args = '{"session_id":4201}';
      await record(tool({ at: 70, name: "write_stdin", args, result: "exited with code 0" }));
      await endTurn();
      expect(await check()).toBeNull();
    });

    test("does not repeat it if it could not be taken back", async () => {
      takeBack({ withdrawn: false });
      await endTurn();
      expect(await check()).toBeNull();
    });
  });

  test("closing during the check sends nothing", async () => {
    endCommand();
    await endTurn();
    const pending = check();
    await session.close();
    expect(await pending).toBeNull();
  });

  test("sends nothing and may close when Codex does not say where the file is", async () => {
    threadRead = () => new Promise(() => {});
    endCommand();
    await endTurn();
    await settle();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = check();
    await appServer.waitForRequest("thread/read");
    expect(await session.canStopRuntime()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toBeNull();
    expect(await session.canStopRuntime()).toBe(true);
  });

  test("tells about a command that ends in a turn restored by a resume", async () => {
    await session.close();
    const thread = {
      id: ROOT,
      path: rolloutPath,
      status: { type: "active" },
      turns: [{ id: "turn-1", status: "inProgress" }],
    };
    appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => ({ data: [ROOT] }),
      "thread/resume": () => ({ thread }),
      "thread/read": () => threadRead(),
    });
    session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: "/workspace/project", model: "gpt-5.4" },
      { provider: "codex", sessionId: ROOT },
      createTestLogger(),
      async () => appServer.child,
    );
    await session.connect();
    await record(start());
    endCommand();
    await endTurn();
    expect((await check())?.text).toContain("session 4201");
  });

  test("ignores a last line that Codex is still writing", async () => {
    const half = tool({ at: 61, args: '{"cmd":"ls"}', result: "README.md" })[1].slice(0, -10);
    await appendFile(rolloutPath!, half);
    endCommand();
    await endTurn();
    expect((await check())?.text).toContain("session 4201");
  });

  test("reads the whole file when it is shorter than it was when the turn began", async () => {
    await record([JSON.stringify({ padding: "x".repeat(10_000) })]);
    await endTurn();
    await startTurn();
    await writeFile(rolloutPath!, `${start().join("\n")}\n`);
    endCommand({ startedIn: "turn-2" });
    await endTurn();
    expect((await check())?.text).toContain("session 4201");
  });

  test.each([
    ["Codex reports no file", async () => void (rolloutPath = null)],
    ["the file is missing", async () => void (await unlink(rolloutPath!))],
    [
      "the file cannot be read",
      async () => {
        // A directory: root can read a file whatever its mode is.
        await unlink(rolloutPath!);
        rolloutPath = home;
      },
    ],
    ["the file has no known format", async () => record(['\u0000junk _call"', "{}"])],
    [
      "tool results have another shape",
      async () => record(start("1").map((text) => text.replaceAll('"output"', '"body"'))),
    ],
    [
      "Codex refuses to name the file",
      async () => {
        threadRead = () => {
          throw new Error("thread not found");
        };
      },
    ],
  ])("tells only what arrived after the turn when %s", async (_, arrange) => {
    await arrange();
    startSubAgent();
    endCommand();
    await endTurn();
    const pending = check();
    endSubAgent("All fine.");
    await settle();
    const text = (await pending)?.text ?? (await check())?.text;
    expect(text).toContain("All fine.");
    expect(text).not.toContain("session 4201");
    expect(await check()).toBeNull();
  });
});

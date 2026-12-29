import { expect, test } from "vitest";
import { CodexUsageMeter } from "./usage-meter.js";

function usage(threadId: string, turnId: string, total: number) {
  const last = {
    inputTokens: 100,
    cachedInputTokens: 60,
    cacheWriteInputTokens: 10,
    outputTokens: 5,
  };
  return { threadId, turnId, tokenUsage: { total: { ...last, inputTokens: total }, last } };
}

test("counts each request of a thread and its subagents once, and none of an earlier session", () => {
  const meter = new CodexUsageMeter();
  const request = (params: unknown) => meter.observe("thread/tokenUsage/updated", params);

  // Codex repeats the last count when it resumes or forks a thread.
  expect(request(usage("root", "old-turn", 100))).toBeNull();

  meter.observe("thread/settings/updated", {
    threadId: "root",
    threadSettings: { model: "gpt-a" },
  });
  meter.observe("turn/started", { threadId: "root", turn: { id: "turn" } });
  const counted = {
    threadId: "root",
    model: "gpt-a",
    tokens: { input: 30, output: 5, cacheRead: 60, cacheWrite: 10 },
    costUsd: null,
  };
  expect(request(usage("root", "turn", 200))).toEqual(counted);
  expect(request(usage("root", "turn", 200))).toBeNull();
  expect(request(usage("root", "turn", 300))).toEqual(counted);

  meter.observe("thread/started", { thread: { id: "child", model: "gpt-b" } });
  meter.observe("turn/started", { threadId: "child", turn: { id: "child-turn" } });
  expect(request(usage("child", "child-turn", 200))).toEqual({
    ...counted,
    threadId: "child",
    model: "gpt-b",
  });
});

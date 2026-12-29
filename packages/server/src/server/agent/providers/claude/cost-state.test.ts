import { writeFileSync } from "node:fs";
import path from "node:path";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "vitest";
import { createTempDirSync } from "../../../../test-utils/temp-dir.js";
import { readClaudeRestoredTotals } from "./cost-state.js";
import { ClaudeResultMeter } from "./metrics.js";

const MODEL = "claude-opus-5-6";

function modelUsage(output: number, model = MODEL) {
  return {
    [model]: {
      inputTokens: output,
      outputTokens: output,
      cacheReadInputTokens: output,
      cacheCreationInputTokens: 0,
      costUSD: output,
    },
  };
}

function result(usage: Record<string, unknown>) {
  return { type: "result", modelUsage: usage } as unknown as SDKResultMessage;
}

function transcript(lines: unknown[]) {
  const file = path.join(createTempDirSync("cost-state-"), "session.jsonl");
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return file;
}

const saved = (output: number) => ({ type: "cost-state", modelUsage: modelUsage(output) });
const message = (length: number) => ({ type: "user", message: { content: "x".repeat(length) } });

async function outputs(meter: ClaudeResultMeter, usage: Record<string, unknown>) {
  const spent = await meter.spent(result(usage));
  return spent.map(({ model, tokens, costUsd }) => [model, tokens.output, costUsd]);
}

test("a resumed session, a fork and an import count on from the totals Claude Code restores", async () => {
  // The totals sit across the border between two read chunks, with a quoted copy after them.
  const chunk = 1024 * 1024;
  const quoted = { type: "user", message: { content: JSON.stringify(saved(9)) } };
  const tail = [quoted, message(chunk)].map((line) => `${JSON.stringify(line)}\n`).join("").length;
  const border = message(chunk - (tail % chunk) - JSON.stringify(message(0)).length - 6);
  const file = transcript([saved(3), message(10), saved(5), border, quoted, message(chunk)]);

  const meter = new ClaudeResultMeter();
  meter.queryStarted(readClaudeRestoredTotals(file));
  // The second result can arrive while the transcript is still being read.
  const [first, second] = await Promise.all([
    outputs(meter, modelUsage(6)),
    outputs(meter, { ...modelUsage(8), ...modelUsage(1, "claude-haiku-5-5") }),
  ]);
  expect(first).toEqual([[MODEL, 1, 1]]);
  expect(second).toEqual([
    [MODEL, 2, 2],
    ["claude-haiku-5-5", 1, 1],
  ]);
  // A crash reports nothing, and the next result goes on from before it.
  expect(await outputs(meter, {})).toEqual([]);
  expect(
    (await outputs(meter, { ...modelUsage(9), ...modelUsage(1, "claude-haiku-5-5") }))[0],
  ).toEqual([MODEL, 1, 1]);
});

test("totals that fell began again, and all of them is new", async () => {
  const meter = new ClaudeResultMeter();
  meter.queryStarted(readClaudeRestoredTotals(transcript([saved(5)])));
  expect(await outputs(meter, modelUsage(2))).toEqual([[MODEL, 2, 2]]);
  // Killed before it saved totals: the transcript has none.
  meter.queryStarted(readClaudeRestoredTotals(transcript([message(1)])));
  expect(await outputs(meter, modelUsage(4))).toEqual([[MODEL, 4, 4]]);
  meter.queryStarted(readClaudeRestoredTotals("/nonexistent/session.jsonl"));
  expect(await outputs(meter, modelUsage(7))).toEqual([[MODEL, 7, 7]]);
});

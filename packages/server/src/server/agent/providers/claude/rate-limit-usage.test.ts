import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { readClaudeRateLimitUsage } from "./rate-limit-usage.js";

test("reads five_hour and seven_day from unifiedWindows into canonical Claude UsageWindows", () => {
  expect(
    readClaudeRateLimitUsage({
      status: "allowed_warning",
      rateLimitType: "seven_day",
      utilization: 0.9,
      resetsAt: 1795917600,
      unifiedWindows: {
        five_hour: { utilization: 0.73, resetsAt: 1795725600, status: "allowed" },
        seven_day: { utilization: 0.9, resetsAt: 1795917600, status: "allowed_warning" },
      },
    }),
  ).toEqual([
    {
      id: "five_hour",
      label: "Session",
      shortLabel: "5h",
      summary: true,
      usedPct: 73,
      remainingPct: 27,
      durationSeconds: 18_000,
      resetsAt: "2026-11-26T20:40:00.000Z",
      tone: "warning",
    },
    {
      id: "weekly",
      label: "Weekly",
      shortLabel: "wk",
      summary: true,
      usedPct: 90,
      remainingPct: 10,
      durationSeconds: 604_800,
      resetsAt: "2026-11-29T02:00:00.000Z",
      tone: "warning",
    },
  ]);
});

test("falls back to the window the event names when unifiedWindows is missing or reshaped", () => {
  expect(
    readClaudeRateLimitUsage({
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: 0.07,
      resetsAt: 1795725600,
      unifiedWindows: { five_hour: "unexpected", seven_day: { utilization: "high" } },
    }),
  ).toEqual([
    {
      id: "five_hour",
      label: "Session",
      shortLabel: "5h",
      summary: true,
      usedPct: 7,
      remainingPct: 93,
      durationSeconds: 18_000,
      resetsAt: "2026-11-26T20:40:00.000Z",
      tone: "ok",
    },
  ]);
});

test("ignores windows the usage report has no canonical mapping for", () => {
  expect(
    readClaudeRateLimitUsage({
      status: "allowed",
      rateLimitType: "seven_day_opus",
      utilization: 0.5,
      unifiedWindows: { overage: { utilization: 0.2 } },
    }),
  ).toEqual([]);
});

test("reads nothing from an event that is not an object", () => {
  expect(readClaudeRateLimitUsage(null)).toBeNull();
  expect(readClaudeRateLimitUsage({ status: "allowed" })).toEqual([]);
});

const FABLE_SCOPE = createHash("sha256").update("usage_scope:fable").digest("hex").slice(0, 12);

test("names Fable's weekly limit by its scope id and leaves out a limit with an unknown id", () => {
  // As Claude Code 2.1.358 sent it for an account without a 5-hour limit.
  const windows = readClaudeRateLimitUsage({
    status: "allowed",
    resetsAt: 1799056800,
    rateLimitType: "seven_day",
    unifiedWindows: { seven_day: { utilization: 0.06, resetsAt: 1799056800, status: "allowed" } },
    usageScopes: {
      others: {
        [FABLE_SCOPE]: { utilization: 0, resets_at: 1799056800, at_limit: false },
        aaaaaaaaaaaa: { utilization: 0.5, resets_at: 1799056800, at_limit: false },
      },
    },
  });
  expect(windows).toEqual([
    expect.objectContaining({ id: "weekly", usedPct: 6, resetsAt: "2027-01-04T10:00:00.000Z" }),
    {
      id: "weekly_model_fable",
      label: "Weekly \u00b7 Fable",
      shortLabel: "wk Fable",
      usedPct: 0,
      remainingPct: 100,
      durationSeconds: 604_800,
      resetsAt: "2027-01-04T10:00:00.000Z",
      tone: "ok",
    },
  ]);
});

test("reads the model limit that the request itself counted toward", () => {
  const read = (usageScopes: unknown) =>
    readClaudeRateLimitUsage({
      unifiedWindows: { seven_day: { utilization: 0.06 } },
      usageScopes,
    })?.map(({ id, usedPct }) => [id, usedPct]);
  expect(
    read({ claimed: { usage_scope: FABLE_SCOPE, utilization: 0.12, resets_at: 1799056800 } }),
  ).toEqual([
    ["weekly", 6],
    ["weekly_model_fable", 12],
  ]);
  // A reshaped entry must not take the other windows with it.
  expect(read({ claimed: FABLE_SCOPE, others: [] })).toEqual([["weekly", 6]]);
});

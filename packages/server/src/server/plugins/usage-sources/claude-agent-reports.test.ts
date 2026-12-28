import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UsageReport, UsageWindow } from "@getpaseo/plugin/server/usage";
import type { UsageProblem, UsageReportEntry } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { ClaudeAgentReports } from "./claude-agent-reports.js";
import { UsageSourceRegistry } from "./index.js";

const NONE_YET: UsageReport = {
  status: "unavailable",
  problem: { kind: "no_quota", detail: "No agent has reported usage" },
};

let directory: string;
let file: string;
let credentials: string;

beforeEach(async () => {
  directory = await createTempDir("claude-agent-reports-");
  file = path.join(directory, "reports.json");
  credentials = path.join(directory, ".credentials.json");
});
afterEach(() => removeTempDir(directory));

function window(id: string, usedPct: number, resetsAt: string | null = null): UsageWindow {
  return { id, label: id, usedPct, resetsAt };
}

/** One Claude agent and a Claude source whose login and answers the test sets. */
function setup() {
  const state = {
    now: Date.parse("2027-01-01T00:00:00.000Z"),
    accountKey: "login",
    report: NONE_YET as UsageReport | Promise<UsageReport>,
    fetches: 0,
  };
  const session = { provider: "claude", env: { HOME: "/work" }, sessionKey: "launch" };
  const registry = new UsageSourceRegistry(
    () => state.now,
    900_000,
    undefined,
    { hasAgent: (id) => id === "agent", usageSession: () => session },
    undefined,
    undefined,
    new ClaudeAgentReports(file),
  );
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async () => [
      { key: state.accountKey, input: { route: { store: "claude", path: credentials } } },
    ],
    fetch: async () => {
      state.fetches += 1;
      return state.report;
    },
  });
  const announced: UsageReportEntry[] = [];
  registry.subscribe((entry) => announced.push(entry));
  const report = (...windows: UsageWindow[]) =>
    registry.observeUsage("agent", { sourceId: "claude", windows });
  const at = (minutes: number) => {
    state.now = Date.parse("2027-01-01T00:00:00.000Z") + minutes * 60_000;
    return new Date(state.now).toISOString();
  };
  return { state, registry, announced, report, at };
}

test("each agent report replaces what agents reported before, with its time and without a fetch", async () => {
  const { state, registry, announced, report, at } = setup();
  expect((await registry.listReports())[0]?.report).toEqual(NONE_YET);

  const first = at(1);
  await report(window("weekly", 6));
  expect(announced.at(-1)).toMatchObject({ id: "claude:login", successfulAt: first });
  expect(announced.at(-1)).not.toHaveProperty("loginErrors");
  expect(announced.at(-1)?.report).toEqual({
    status: "available",
    observedAt: first,
    windows: [window("weekly", 6)],
  });

  const second = at(2);
  await report(window("five_hour", 1), window("weekly", 7));
  const [listed] = await registry.listReports();
  expect(listed).toMatchObject({ successfulAt: second });
  expect(listed?.report).toMatchObject({ windows: [{ usedPct: 1 }, { usedPct: 7 }] });

  // A limit the account no longer has goes away, and one that has reset is not shown.
  at(3);
  await report(window("weekly", 7), window("five_hour", 1, "2027-01-01T00:02:30.000Z"));
  expect((await registry.listReports())[0]?.report).toMatchObject({
    windows: [window("weekly", 7)],
  });
  expect(state.fetches).toBe(1);
});

test("a report is stored by credential file even when usage was never listed", async () => {
  const { state, report, at } = setup();
  const observedAt = at(5);
  await report(window("weekly", 6));
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    [credentials]: { observedAt, windows: [window("weekly", 6)] },
  });
  expect(state.fetches).toBe(0);
});

test("a report that arrives after a later one does not replace it in the file", async () => {
  const reports = new ClaudeAgentReports(file);
  const login = { route: { store: "claude", path: credentials } };
  const later = { observedAt: "2027-01-01T00:00:02.000Z", windows: [window("weekly", 9)] };
  await reports.record([login], later.observedAt, later.windows);
  await reports.record([login], "2027-01-01T00:00:00.000Z", [window("weekly", 6)]);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ [credentials]: later });
});

test.each<UsageProblem>([
  { kind: "expired", expiresAt: "2027-01-01T00:00:00.000Z" },
  { kind: "rejected", status: 401 },
])("a report replaces a cached $kind login only once there is a token", async (problem) => {
  const { state, registry, report, at } = setup();
  state.report = { status: "available", windows: [window("weekly", 5)] };
  await registry.listReports();
  at(1);
  state.report = { status: "unavailable", problem };
  await registry.listReports({ forceRefresh: true });
  at(2);
  await report(window("weekly", 6));
  expect((await registry.listReports())[0]?.report).toEqual(state.report);

  await writeFile(path.join(directory, ".long-lived-token"), "made-up");
  const observedAt = at(3);
  await report(window("weekly", 7));
  const [entry] = await registry.listReports();
  expect(entry).toMatchObject({ successfulAt: observedAt, report: { observedAt } });
  expect(entry?.report).toMatchObject({ windows: [window("weekly", 7)] });
  expect(entry).not.toHaveProperty("lastSuccessful");
  expect(state.fetches).toBe(2);
});

test("a report outlives a fetch that was already under way", async () => {
  const { state, registry, report, at } = setup();
  let answer: (report: UsageReport) => void = () => {};
  state.report = new Promise((resolve) => (answer = resolve));
  const listing = registry.listReports();
  await expect.poll(() => state.fetches, { timeout: 10_000 }).toBe(1);
  const observedAt = at(1);
  const reporting = report(window("weekly", 6));
  answer(NONE_YET);
  await Promise.all([listing, reporting]);
  expect((await registry.listReports())[0]).toMatchObject({
    successfulAt: observedAt,
    report: { windows: [{ usedPct: 6 }] },
  });
});

test("a report reaches the entry the login moved to when it expired", async () => {
  const { state, registry, report, at } = setup();
  state.accountKey = "account";
  state.report = { status: "available", windows: [window("weekly", 5)] };
  await registry.listReports();
  await report(window("weekly", 6));

  state.accountKey = "login";
  state.report = NONE_YET;
  at(1);
  await registry.listReports();
  const observedAt = at(2);
  await report(window("weekly", 7));
  expect(await registry.listReports()).toMatchObject([
    { id: "claude:login", successfulAt: observedAt, report: { windows: [{ usedPct: 7 }] } },
  ]);
});

test("a fetched agent report shows its own time and is read again when a window resets", async () => {
  const { state, registry, at } = setup();
  const observedAt = new Date(state.now).toISOString();
  state.report = {
    status: "available",
    observedAt,
    windows: [window("five_hour", 1, "2027-01-01T00:12:00.000Z"), window("weekly", 6)],
  };
  at(10);
  expect((await registry.listReports())[0]?.successfulAt).toBe(observedAt);
  at(11);
  await registry.listReports();
  expect(state.fetches).toBe(1);
  at(12);
  state.report = NONE_YET;
  const [entry] = await registry.listReports();
  expect(state.fetches).toBe(2);
  // The values that no longer hold are not offered as the last successful ones.
  expect(entry?.report).toEqual(NONE_YET);
  expect(entry?.lastSuccessful).toBeUndefined();
});

test("a report of the usage API takes new windows and keeps what agents do not report", async () => {
  const { state, registry, report, at } = setup();
  state.report = {
    status: "available",
    planLabel: "Max",
    windows: [window("weekly", 5), window("weekly_model_other", 3)],
  };
  await registry.listReports();
  const observedAt = at(1);
  await report(window("weekly", 6), window("weekly_model_fable", 1));
  const [entry] = await registry.listReports();
  expect(entry).toMatchObject({ successfulAt: observedAt, report: { planLabel: "Max" } });
  expect(entry?.report).toMatchObject({
    windows: [
      { id: "weekly", usedPct: 6 },
      { id: "weekly_model_other", usedPct: 3 },
      { id: "weekly_model_fable", usedPct: 1 },
    ],
  });
  expect(state.fetches).toBe(1);
});

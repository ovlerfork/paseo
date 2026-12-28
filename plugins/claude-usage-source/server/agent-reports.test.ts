import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UsageInput } from "../shared/input.js";
import { discover, fetchUsage } from "./usage.js";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const OBSERVED_AT = "2027-01-01T11:00:00.000Z";
const WEEKLY = { id: "weekly", label: "Weekly", usedPct: 6, resetsAt: "2027-01-04T10:00:00.000Z" };
const SESSION = {
  id: "five_hour",
  label: "Session",
  usedPct: 1,
  resetsAt: "2027-01-01T11:30:00.000Z",
};

let dir: string;
let input: UsageInput;
let agentReportsFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-agent-reports-"));
  input = { route: { store: "claude", path: join(dir, ".credentials.json") } };
  agentReportsFile = join(dir, "agent-reports.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function signInWithToken(at = "2027-01-01T10:00:00.000Z") {
  const file = join(dir, ".long-lived-token");
  writeFileSync(file, "made-up");
  utimesSync(file, new Date(at), new Date(at));
}

function storeLogin(expiresAt: number) {
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: `made-up ${dir}`, expiresAt } }),
  );
}

function agentsReported(...windows: unknown[]) {
  writeFileSync(
    agentReportsFile,
    JSON.stringify({ [join(dir, ".credentials.json")]: { observedAt: OBSERVED_AT, windows } }),
  );
}

const rejects: typeof fetch = async () => new Response(null, { status: 401 });
const lookup = () => ({ now: () => NOW, platform: "linux" as const, agentReportsFile });
const usage = () => fetchUsage(input, rejects, lookup());
const accounts = (offline: boolean) =>
  discover(
    { kind: "session", provider: "claude", env: { HOME: dir, CLAUDE_CONFIG_DIR: dir }, offline },
    lookup(),
    rejects,
  );

describe("Claude signed in with a long-lived token", () => {
  it.each([
    ["expired", () => storeLogin(NOW - 1)],
    ["missing", () => {}],
    ["rejected", () => storeLogin(NOW + 3_600_000)],
  ])("shows what agents reported when the stored login is %s", async (_state, prepare) => {
    prepare();
    signInWithToken();
    agentsReported(WEEKLY);
    expect(await usage()).toEqual({
      status: "available",
      observedAt: OBSERVED_AT,
      windows: [WEEKLY],
    });
    // Agents' reports find the login under the same key as the usage list.
    const listed = await accounts(false);
    expect(listed).toMatchObject([{ input }]);
    expect(await accounts(true)).toEqual(listed);
  });

  it("leaves out a window that has reset", async () => {
    signInWithToken();
    agentsReported(SESSION, WEEKLY);
    expect(await usage()).toMatchObject({ windows: [WEEKLY] });
    agentsReported(SESSION);
    expect(await usage()).toMatchObject({ status: "unavailable", problem: { kind: "no_quota" } });
  });

  it("says that no agent has reported, also when the reports are older than the token", async () => {
    storeLogin(NOW - 1);
    signInWithToken();
    const none = {
      status: "unavailable",
      problem: { kind: "no_quota", detail: expect.stringMatching(/^No Claude agent has reported/) },
    };
    expect(await usage()).toEqual(none);
    agentsReported(WEEKLY);
    signInWithToken("2027-01-01T11:30:00.000Z");
    expect(await usage()).toEqual(none);
  });

  it("reports the stored login's own problem when there is no token", async () => {
    agentsReported(WEEKLY);
    expect(await accounts(false)).toEqual([]);
    await expect(usage()).rejects.toThrow("no longer exists");
    storeLogin(NOW + 3_600_000);
    expect(await usage()).toMatchObject({ problem: { kind: "rejected", status: 401 } });
    storeLogin(NOW - 1);
    expect(await usage()).toMatchObject({ problem: { kind: "expired" } });
  });
});

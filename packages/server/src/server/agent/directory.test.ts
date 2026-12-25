import { resolveWorkspaceRootAgent } from "../workspace-directory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { buildStoredAgentPayload, toAgentSummary } from "./agent-projections.js";
import { AgentStorage, type StoredAgentRecord } from "./agent-storage.js";
import type { ManagedAgent } from "./agent-manager.js";
import { AgentDirectory, type BackgroundVisibility } from "./directory.js";
import type { AgentSummariesFilter } from "../messages.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";

const NOW = "2026-03-01T12:00:00.000Z";

let home: string;
let storage: AgentStorage;
let directory: AgentDirectory;

function workspace(workspaceId: string, background: boolean): PersistedWorkspaceRecord {
  return {
    workspaceId,
    projectId: "project",
    cwd: home,
    kind: "local_checkout",
    displayName: workspaceId,
    background,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-directory-"));
  storage = new AgentStorage(home, createTestLogger());
  const base = {
    provider: "codex",
    cwd: home,
    createdAt: NOW,
    updatedAt: NOW,
    labels: {},
    lastStatus: "idle" as const,
  };
  await storage.upsert({ ...base, id: "visible", workspaceId: "open" });
  await storage.upsert({ ...base, id: "background", workspaceId: "open", background: true });
  await storage.upsert({ ...base, id: "in-background-workspace", workspaceId: "hidden" });
  await storage.upsert({ ...base, id: "internal", workspaceId: "open", internal: true });
  const workspaces = [workspace("open", false), workspace("hidden", true)];
  directory = new AgentDirectory({
    storage,
    manager: { listAgents: () => [] },
    workspaces: {
      get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
    },
    projectLive: () => {
      throw new Error("No live agents in this suite");
    },
    projectStored: (record) =>
      buildStoredAgentPayload(record, ["codex"], (_provider, own) => own ?? {}),
    isProviderVisible: () => true,
    isStoredProviderAvailable: () => true,
  });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function listedIds(includeBackground: BackgroundVisibility): Promise<string[]> {
  return (await directory.list({ includeBackground })).map((agent) => agent.id).toSorted();
}

test("default lists hide agents that are background or live in a background workspace", async () => {
  expect(await listedIds(false)).toEqual(["visible"]);
});

test("inclusive lists show every background agent", async () => {
  expect(await listedIds(true)).toEqual(["background", "in-background-workspace", "visible"]);
});

test("workspace-only visibility hides agent-level background agents from older clients", async () => {
  expect(await listedIds("workspaces")).toEqual(["in-background-workspace", "visible"]);
});

test("includes applies the same visibility to a single agent", async () => {
  const background = { workspaceId: "open", background: true };
  const inBackgroundWorkspace = { workspaceId: "hidden" };
  expect(await directory.includes(background)).toBe(false);
  expect(await directory.includes(background, "workspaces")).toBe(false);
  expect(await directory.includes(background, true)).toBe(true);
  expect(await directory.includes(inBackgroundWorkspace)).toBe(false);
  expect(await directory.includes(inBackgroundWorkspace, "workspaces")).toBe(true);
});

test("prompt recency ignores background agents", async () => {
  const base = {
    provider: "codex",
    cwd: home,
    workspaceId: "open",
    createdAt: NOW,
    updatedAt: NOW,
    labels: {},
    lastStatus: "idle" as const,
  };
  await storage.upsert({ ...base, id: "visible", lastUserMessageAt: "2026-03-02T00:00:00.000Z" });
  await storage.upsert({
    ...base,
    id: "background",
    background: true,
    lastUserMessageAt: "2026-03-03T00:00:00.000Z",
  });
  expect(await directory.workspaceLastUserMessageTimes()).toEqual(
    new Map([["open", "2026-03-02T00:00:00.000Z"]]),
  );
});

test("scoped status queries retain cross-workspace parent context", async () => {
  const base = { provider: "codex", cwd: home, createdAt: NOW, updatedAt: NOW };
  await storage.upsert({ ...base, id: "parent", workspaceId: "open" });
  await storage.upsert({
    ...base,
    id: "child",
    workspaceId: "hidden",
    labels: { "paseo.parent-agent-id": "parent" },
    lastStatus: "running",
  });
  const agents = await directory.list({
    workspaceIds: ["hidden"],
    includeBackground: true,
    includeAncestors: true,
  });
  const child = agents.find((agent) => agent.id === "child")!;
  expect(
    resolveWorkspaceRootAgent(child, new Map(agents.map((agent) => [agent.id, agent])))?.id,
  ).toBe("child");
  expect(child.status).toBe("running");
  expect(
    (await directory.list({ workspaceIds: ["hidden"], includeBackground: true })).map((a) => a.id),
  ).not.toContain("parent");
});

test("summaries hold what the snapshots of the whole directory say, each agent once", async () => {
  const thinking = (configured: string | null, runtime?: string | null) => ({
    config: { model: "configured-model", thinkingOptionId: configured },
    runtimeInfo: {
      provider: "codex",
      sessionId: null,
      ...(runtime === undefined ? {} : { model: "running-model", thinkingOptionId: runtime }),
    },
  });
  const variants: Partial<StoredAgentRecord>[] = [
    thinking("high"),
    thinking("high", "low"),
    // The running agent says it does not think, whatever was configured.
    thinking("high", null),
    { lastUserMessageAt: "2026-02-28T08:00:00Z", lastActivityAt: "2026-03-02T08:00:00.000Z" },
    { labels: { team: 'quoted "b"' }, background: true, title: "Task" },
    { archivedAt: null, workspaceId: "hidden" },
    { provider: "uninstalled" },
    { provider: "hidden-provider" },
    { internal: true },
    { workspaceId: undefined },
    // Enough for a second batch.
    ...Array.from({ length: 600 }, () => ({})),
  ];
  for (const [index, variant] of variants.entries()) {
    await storage.upsert({
      id: `variant-${index}`,
      provider: "codex",
      cwd: home,
      workspaceId: "open",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: NOW,
      labels: {},
      lastStatus: "closed",
      ...variant,
    });
  }
  // A live agent speaks for itself, also when its stored record says something else.
  const running = { id: "variant-0", cwd: home, workspaceId: "open", labels: {} } as ManagedAgent;
  const project = (record: StoredAgentRecord) =>
    buildStoredAgentPayload(record, ["codex"], (_provider, own) => own ?? {});
  const history = new AgentDirectory({
    storage,
    manager: { listAgents: () => [running] },
    workspaces: { get: async (id) => workspace(id, id === "hidden") },
    projectLive: async (agent) => ({
      ...project((await storage.get(agent.id))!),
      title: "Live title",
    }),
    projectStored: project,
    isProviderVisible: (provider) => provider !== "hidden-provider",
    isStoredProviderAvailable: (record) => record.provider !== "uninstalled",
  });

  const listed = [];
  for await (const batch of history.summaries(new Set(["open", "hidden"]))) listed.push(...batch);

  const snapshots = await history.list({ includeArchived: true, includeBackground: true });
  const expected = snapshots.filter((agent) => agent.workspaceId).map(toAgentSummary);
  const byId = (left: { id: string }, right: { id: string }) => (left.id < right.id ? -1 : 1);
  expect(listed.toSorted(byId)).toEqual(expected.toSorted(byId));
  expect(listed.length).toBeGreaterThan(600);
  const find = (id: string) => listed.find((agent) => agent.id === id);
  expect(find("variant-0")?.title).toBe("Live title");
  expect(find("variant-1")?.effectiveThinkingOptionId).toBe("low");
  expect(find("variant-2")?.effectiveThinkingOptionId).toBeNull();
});

test("filtered summaries hold the agents the whole directory has", async () => {
  const request = (id: string): AgentPermissionRequest => ({
    id,
    provider: "codex",
    name: "Write",
    kind: "tool",
  });
  const topic = join(home, "topic");
  const agent = (id: string, fields: Partial<StoredAgentRecord> = {}): StoredAgentRecord => ({
    id,
    provider: "codex",
    cwd: topic,
    workspaceId: "open",
    createdAt: NOW,
    updatedAt: NOW,
    labels: {},
    lastStatus: "idle",
    ...fields,
  });
  const live = [
    agent("several"),
    agent("live-archived", { archivedAt: NOW }),
    agent("live-background", { background: true }),
    agent("live-internal", { internal: true }),
    agent("not-waiting"),
  ];
  const stored = [
    agent("stored"),
    agent("stored-archived", { archivedAt: NOW }),
    agent("stored-background", { archivedAt: NOW, background: true }),
    agent("nested", { archivedAt: NOW, cwd: join(topic, "nested") }),
    agent("in-hidden-workspace", { archivedAt: NOW, workspaceId: "hidden" }),
  ];
  for (const record of [...live, ...stored]) await storage.upsert(record);
  const pending: Record<string, AgentPermissionRequest[]> = {
    several: [request("z"), request("a")],
    "live-archived": [request("b")],
    "live-background": [request("c")],
    "live-internal": [request("d")],
  };
  const project = (record: StoredAgentRecord) =>
    buildStoredAgentPayload(record, ["codex"], (_provider, own) => own ?? {});
  const history = new AgentDirectory({
    storage,
    manager: { listAgents: () => live as unknown as ManagedAgent[] },
    workspaces: { get: async (id) => workspace(id, id === "hidden") },
    projectLive: async ({ id }) => ({
      ...project((await storage.get(id))!),
      pendingPermissions: pending[id] ?? [],
    }),
    projectStored: project,
    isProviderVisible: () => true,
    isStoredProviderAvailable: () => true,
  });
  const listed = async (workspaceIds: string[], filter: AgentSummariesFilter) => {
    const agents = [];
    for await (const batch of history.summaries(new Set(workspaceIds), filter)) {
      agents.push(...batch);
    }
    return agents;
  };

  const waiting = await listed(["open", "hidden"], { pendingPermissions: true });
  expect(waiting.map(({ id, pendingPermissions }) => [id, pendingPermissions])).toEqual([
    ["several", [request("z"), request("a")]],
    ["live-archived", [request("b")]],
    ["live-background", [request("c")]],
  ]);

  const there = await listed(["open"], { cwds: [topic], excludeBackground: true });
  const ids = there.map(({ id }) => id).toSorted();
  expect(ids).toEqual(["live-archived", "not-waiting", "several", "stored", "stored-archived"]);
  const snapshots = await history.list({ includeArchived: true });
  const expected = snapshots.filter(({ cwd }) => cwd === topic).map(({ id }) => id);
  expect(ids).toEqual(expected.toSorted());
});

async function withAgentQueryDirectory(run: (directory: AgentDirectory) => Promise<void>) {
  const queryHome = await mkdtemp(join(tmpdir(), "agent-directory-query-"));
  try {
    const userHome = homedir();
    const repoCwd = join(userHome, "dev", "paseo");
    const subCwd = join(repoCwd, "packages", "server");
    const siblingCwd = join(userHome, "dev", "paseo-other");
    const workspaces: PersistedWorkspaceRecord[] = [
      {
        workspaceId: "wks_main",
        projectId: "prj_1",
        cwd: repoCwd,
        kind: "local_checkout",
        displayName: "main",
        branch: "main",
        background: false,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
      {
        workspaceId: "wks_sub",
        projectId: "prj_1",
        cwd: subCwd,
        kind: "worktree",
        displayName: "feat-sub",
        branch: "feat/sub",
        background: false,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
      {
        workspaceId: "wks_sibling",
        projectId: "prj_2",
        cwd: siblingCwd,
        kind: "local_checkout",
        displayName: "other",
        branch: "main",
        background: false,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
    ];
    const queryStorage = new AgentStorage(queryHome, createTestLogger());
    await queryStorage.upsert({
      id: "ag-running",
      provider: "codex",
      config: { model: "gpt-5.4" },
      cwd: subCwd,
      workspaceId: "wks_sub",
      title: "Relay Lead",
      labels: { role: "lead" },
      lastStatus: "running",
      createdAt: NOW,
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-idle",
      provider: "claude",
      config: { model: "claude-sonnet-4-6" },
      cwd: repoCwd,
      workspaceId: "wks_main",
      title: "Builder",
      labels: { role: "worker" },
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-02T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-archived",
      provider: "codex",
      cwd: repoCwd,
      workspaceId: "wks_main",
      title: "Archived Lead",
      labels: { role: "lead" },
      lastStatus: "closed",
      createdAt: NOW,
      updatedAt: "2026-03-03T12:00:00.000Z",
      archivedAt: "2026-03-03T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-sibling",
      provider: "codex",
      cwd: siblingCwd,
      workspaceId: "wks_sibling",
      title: "Sibling",
      labels: { role: "lead" },
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-04T12:00:00.000Z",
    });

    const queryDir = new AgentDirectory({
      storage: queryStorage,
      manager: { listAgents: () => [] },
      workspaces: {
        get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
      },
      resolveProjectPlacement: async (workspaceId) => {
        const ws = workspaces.find((entry) => entry.workspaceId === workspaceId);
        if (!ws) return null;
        return {
          projectKey: ws.projectId,
          projectName: ws.projectId === "prj_1" ? "Paseo Repo" : "Other Repo",
          workspaceName: ws.displayName,
          checkout: {
            isGit: true,
            currentBranch: ws.branch ?? null,
            repoRoot: ws.cwd,
            worktreeRoot: ws.cwd,
            isPaseoWorktree: ws.kind === "worktree",
            remoteUrl: null,
          },
        };
      },
      projectLive: () => {
        throw new Error("No live agents");
      },
      projectStored: (record) =>
        buildStoredAgentPayload(record, ["codex", "claude"], (_provider, own) => own ?? {}),
      isProviderVisible: () => true,
      isStoredProviderAvailable: () => true,
    });

    await run(queryDir);
  } finally {
    await rm(queryHome, { recursive: true, force: true });
  }
}

test("queryAgents filters by workspaceId, cwd, statuses, labels, archived, and background", async () => {
  await withAgentQueryDirectory(async (queryDir) => {
    // cwd expands ~/ and matches descendants but not sibling prefix (sorted by updated_at desc)
    const byCwd = await queryDir.queryAgents({ cwd: "~/dev/paseo" });
    expect(byCwd.entries.map((e) => e.agent.id)).toEqual(["ag-idle", "ag-running"]);
    expect(byCwd.totalCount).toBe(2);
    expect(byCwd.hasMore).toBe(false);

    // workspaceId filter
    expect(
      (await queryDir.queryAgents({ workspaceId: "wks_main" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-idle"]);

    // statuses + labels + includeArchived
    expect(
      (
        await queryDir.queryAgents({
          statuses: ["closed"],
          labels: { role: "lead" },
          includeArchived: true,
        })
      ).entries.map((e) => e.agent.id),
    ).toEqual(["ag-archived"]);

    // query matches provider/model, branch, projectName, id, title
    expect(
      (await queryDir.queryAgents({ query: "codex/gpt-5.4" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-running"]);
    expect(
      (await queryDir.queryAgents({ query: "feat/sub" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-running"]);
    expect(
      (await queryDir.queryAgents({ query: "Other Repo" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-sibling"]);
  });
});

test.runIf(process.platform === "win32")(
  "queryAgents expands ~\\ backslash home prefix on Windows",
  async () => {
    await withAgentQueryDirectory(async (queryDir) => {
      const byBackslashCwd = await queryDir.queryAgents({ cwd: "~\\dev\\paseo" });
      expect(byBackslashCwd.entries.map((e) => e.agent.id)).toEqual(["ag-idle", "ag-running"]);
    });
  },
);

test("queryAgents defaults to updated_at desc with cursor pagination without query and ranks by match class then recency with query", async () => {
  const sortHome = await mkdtemp(join(tmpdir(), "agent-directory-sort-"));
  try {
    const queryStorage = new AgentStorage(sortHome, createTestLogger());
    const wsNewer: PersistedWorkspaceRecord = {
      workspaceId: "wks_newer",
      projectId: "prj_sort",
      cwd: home,
      kind: "local_checkout",
      displayName: "newer",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };
    const wsOlder: PersistedWorkspaceRecord = {
      workspaceId: "wks_older",
      projectId: "prj_sort",
      cwd: home,
      kind: "local_checkout",
      displayName: "older",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };
    const workspaces = [wsNewer, wsOlder];
    await queryStorage.upsert({
      id: "ag-idle-attention",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_older",
      title: "relay attention",
      lastStatus: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      createdAt: NOW,
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-running-word",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_older",
      title: "relay worker",
      lastStatus: "running",
      createdAt: NOW,
      updatedAt: "2026-03-02T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-inside-word",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_newer",
      title: "unrelayed",
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-04T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-scattered",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_newer",
      title: "rxexlxaxy",
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-05T12:00:00.000Z",
    });

    const resolvedPlacementIds: string[] = [];
    const queryDir = new AgentDirectory({
      storage: queryStorage,
      manager: { listAgents: () => [] },
      workspaces: {
        get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
      },
      listWorkspaceProjectKeys: async (workspaceIds) =>
        new Map(
          workspaces
            .filter((entry) => workspaceIds.includes(entry.workspaceId))
            .map((entry) => [entry.workspaceId, entry.projectId]),
        ),
      resolveProjectPlacement: async (workspaceId) => {
        resolvedPlacementIds.push(workspaceId);
        const ws = workspaces.find((entry) => entry.workspaceId === workspaceId);
        if (!ws) return null;
        return {
          projectKey: ws.projectId,
          projectName: "Sort Project",
          workspaceName: ws.displayName,
          checkout: {
            isGit: false,
            currentBranch: null,
            repoRoot: ws.cwd,
            worktreeRoot: ws.cwd,
            isPaseoWorktree: false,
            remoteUrl: null,
          },
        };
      },
      projectLive: () => {
        throw new Error("No live agents");
      },
      projectStored: (record) =>
        buildStoredAgentPayload(record, ["codex"], (_provider, own) => own ?? {}),
      isProviderVisible: () => true,
      isStoredProviderAvailable: () => true,
    });

    // Without query: updated_at desc (matching fetch_agents_request), cursor pagination, and bounded placement resolution
    const unfilteredP1 = await queryDir.queryAgents({ requireProjectPlacement: true, limit: 2 });
    expect(unfilteredP1.totalCount).toBe(4);
    expect(unfilteredP1.hasMore).toBe(true);
    expect(unfilteredP1.nextCursor).toBeTypeOf("string");
    expect(unfilteredP1.entries.map((e) => e.agent.id)).toEqual(["ag-scattered", "ag-inside-word"]);
    expect(resolvedPlacementIds).toEqual(["wks_newer"]);

    resolvedPlacementIds.length = 0;
    const unfilteredP2 = await queryDir.queryAgents({
      requireProjectPlacement: true,
      limit: 2,
      cursor: unfilteredP1.nextCursor!,
    });
    expect(unfilteredP2.totalCount).toBe(4);
    expect(unfilteredP2.hasMore).toBe(false);
    expect(unfilteredP2.nextCursor).toBeNull();
    expect(unfilteredP2.entries.map((e) => e.agent.id)).toEqual([
      "ag-running-word",
      "ag-idle-attention",
    ]);
    expect(resolvedPlacementIds).toEqual(["wks_older"]);

    // With query: word matches first (ordered by recency desc), then inside-word, then scattered
    const ranked = await queryDir.queryAgents({ query: "relay", limit: 3 });
    expect(ranked.totalCount).toBe(4);
    expect(ranked.hasMore).toBe(true);
    expect(ranked.entries.map((e) => e.agent.id)).toEqual([
      "ag-running-word",
      "ag-idle-attention",
      "ag-inside-word",
    ]);

    // With order: "attention", unqueried results sort by attention, status priority, then recency desc across pages
    const attentionP1 = await queryDir.queryAgents({ order: "attention", limit: 2 });
    expect(attentionP1.totalCount).toBe(4);
    expect(attentionP1.hasMore).toBe(true);
    expect(attentionP1.entries.map((e) => e.agent.id)).toEqual([
      "ag-idle-attention",
      "ag-running-word",
    ]);
    const attentionP2 = await queryDir.queryAgents({
      order: "attention",
      limit: 2,
      cursor: attentionP1.nextCursor!,
    });
    expect(attentionP2.hasMore).toBe(false);
    expect(attentionP2.nextCursor).toBeNull();
    expect(attentionP2.entries.map((e) => e.agent.id)).toEqual(["ag-scattered", "ag-inside-word"]);
  } finally {
    await rm(sortHome, { recursive: true, force: true });
  }
});

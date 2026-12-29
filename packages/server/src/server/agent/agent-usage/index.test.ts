import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  FORMER_PARENT_AGENT_ID_LABEL,
  PARENT_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { expect, onTestFinished, test } from "vitest";
import { createTempDirSync } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { creationStoreSchema } from "../../creation/index.js";
import { openDaemonDatabase, type SchemaModule } from "../../database/index.js";
import type { SpentUsage } from "../agent-sdk-types.js";
import { agentStorageSchema, type StoredAgentRecord } from "../agent-storage.js";
import { AgentUsageLedger, agentUsageSchema, type CodexUsage } from "./index.js";

const DAY_ONE = "2026-12-01T10:00:00.000Z";
const PRICES = {
  openai: {
    models: {
      "gpt-a": {
        cost: {
          input: 2,
          output: 10,
          cache_read: 1,
          tiers: [
            { input: 4, output: 20, cache_read: 2, tier: { type: "context", size: 272_000 } },
          ],
        },
        experimental: {
          modes: {
            fast: {
              cost: { input: 20, output: 100, cache_read: 10 },
              provider: { body: { service_tier: "priority" } },
            },
          },
        },
      },
    },
  },
};

const NOTHING = { inputTokens: null, outputTokens: null, costUsd: null };

function record(id: string, fields: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
  return {
    id,
    provider: "claude",
    cwd: "/work",
    createdAt: DAY_ONE,
    updatedAt: DAY_ONE,
    lastStatus: "closed",
    labels: {},
    metadata: {},
    ...fields,
  };
}

const under = (parent: string) => ({ labels: { [PARENT_AGENT_ID_LABEL]: parent } });

function spent(model: string, input: number, output: number, costUsd: number | null): SpentUsage {
  return { model, tokens: { input, output, cacheRead: 0, cacheWrite: 0 }, costUsd };
}

function setUp() {
  const home = createTempDirSync("agent-usage-");
  const logger = createTestLogger();
  const open = (modules: SchemaModule[]) =>
    openDaemonDatabase({ path: path.join(home, "paseo.db"), modules, logger });

  function start(options: { fetchPriceCatalog?: () => Promise<unknown> } = {}) {
    const database = open([creationStoreSchema, agentStorageSchema, agentUsageSchema]);
    onTestFinished(() => database.close());
    const ledger = new AgentUsageLedger({
      database,
      paseoHome: home,
      codexHome: path.join(home, "codex"),
      logger,
      fetchPriceCatalog: options.fetchPriceCatalog ?? (async () => PRICES),
    });
    return {
      ledger,
      store: (agent: StoredAgentRecord) =>
        database.write((sql) =>
          sql.run(
            "INSERT INTO agents (id, provider, cwd, last_status, created_at, updated_at, " +
              "archived_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            agent.id,
            agent.provider,
            agent.cwd,
            agent.lastStatus,
            agent.createdAt,
            agent.updatedAt,
            agent.archivedAt ?? null,
            JSON.stringify(agent),
          ),
        ),
      remove: (id: string) =>
        database.write((sql) => sql.run("DELETE FROM agents WHERE id = ?", id)),
    };
  }

  /** Stores agents the way a daemon that did not record usage left them. */
  function storeBefore(
    agents: StoredAgentRecord[],
    receipts: { id: string; parent: string }[] = [],
  ) {
    const database = open([creationStoreSchema, agentStorageSchema]);
    database.write((sql) => {
      for (const agent of agents) {
        sql.run(
          "INSERT INTO agents (id, provider, cwd, last_status, created_at, updated_at, " +
            "archived_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          agent.id,
          agent.provider,
          agent.cwd,
          agent.lastStatus,
          agent.createdAt,
          agent.updatedAt,
          agent.archivedAt ?? null,
          JSON.stringify(agent),
        );
      }
      for (const { id, parent } of receipts) {
        sql.run(
          "INSERT INTO creation_receipts (identity, kind, fingerprint, phase, snapshot_json, " +
            "created_at_ms, updated_at_ms) VALUES (?, 'agent', '', 'completed', ?, 0, 0)",
          id,
          JSON.stringify({ agentId: id, agent: { labels: { [PARENT_AGENT_ID_LABEL]: parent } } }),
        );
      }
    });
    database.close();
  }

  function writeRollout(threadId: string, lines: unknown[]) {
    const directory = path.join(home, "codex", "sessions", "2026", "12", "01");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, `rollout-2026-12-01T10-00-00-${threadId}.jsonl`),
      lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""),
    );
  }
  return { start, storeBefore, writeRollout };
}

test("sums the agents below one per provider and model, archived ones included", () => {
  const { ledger, store } = setUp().start();
  store(record("root"));
  store(record("a", under("root")));
  store(record("b", { ...under("root"), archivedAt: DAY_ONE }));
  store(record("a1", { ...under("a"), provider: "pi" }));
  store(record("elsewhere"));
  const claude = (id: string, ...entries: SpentUsage[]) =>
    ledger.record(id, { type: "usage_spent", provider: "claude", spent: entries });
  void claude("root", spent("opus", 1, 2, 5));
  void claude("a", spent("opus", 10, 20, 1), spent("haiku", 1, 1, 0.25));
  void claude("a", spent("opus", 10, 20, 1));
  void claude("elsewhere", spent("opus", 100, 100, 100));

  expect(ledger.readTree("root")).toEqual({
    total: 3,
    levels: [2, 1],
    withoutUsage: 2,
    groups: [
      {
        provider: "claude",
        agents: 2,
        usage: { inputTokens: 21, outputTokens: 41, costUsd: 2.25 },
        models: [
          { model: "opus", agents: 1, usage: { inputTokens: 20, outputTokens: 40, costUsd: 2 } },
          { model: "haiku", agents: 1, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25 } },
        ],
      },
      { provider: "pi", agents: 1, usage: NOTHING, models: [] },
    ],
    totals: { inputTokens: 21, outputTokens: 41, costUsd: 2.25 },
    own: { inputTokens: 1, outputTokens: 2, costUsd: 5 },
  });
  expect(ledger.readTree("nobody")).toBeNull();
});

test("agents that name each other as parent, and a deleted parent, do no harm", async () => {
  const { ledger, store, remove } = setUp().start();
  store(record("x", under("y")));
  store(record("y", under("x")));
  store(record("orphan", under("gone")));
  store(record("gone", under("x")));
  await ledger.record("gone", {
    type: "usage_spent",
    provider: "claude",
    spent: [spent("opus", 1, 1, 1)],
  });
  remove("gone");

  expect(ledger.readTree("x")).toMatchObject({ total: 1, levels: [1], totals: NOTHING });
  expect(ledger.readTree("orphan")).toMatchObject({ total: 0, levels: [], groups: [] });
  // What a deleted agent still reports has nowhere to go.
  await ledger.record("gone", {
    type: "usage_spent",
    provider: "claude",
    spent: [spent("opus", 1, 1, 1)],
  });
  expect(ledger.readTree("gone")).toBeNull();
});

test("an earlier daemon's agents keep the usage and the parents their records still show", () => {
  const { start, storeBefore } = setUp();
  const shown = (tokens: string, cost: string) => [
    { label: "Tokens", value: tokens },
    { label: "Cache (last turn)", value: "99%" },
    { label: "Cost", value: cost },
  ];
  storeBefore(
    [
      record("archived-parent", { archivedAt: DAY_ONE }),
      record("open-parent"),
      record("child", {
        runtimeInfo: { provider: "claude", sessionId: null, model: "claude-opus-5-6-20261001" },
        sessionMetrics: shown("6.1K ↑ · 1.2M ↓", "$19.78"),
      }),
      record("detached-by-hand", { sessionMetrics: shown("1 ↑ · 1 ↓", "<$0.001") }),
      record("without", under("archived-parent")),
    ],
    [
      { id: "child", parent: "archived-parent" },
      { id: "detached-by-hand", parent: "open-parent" },
    ],
  );
  const { ledger } = start();
  const usage = { inputTokens: 6_100, outputTokens: 1_200_000, costUsd: 19.78 };
  expect(ledger.readTree("archived-parent")).toMatchObject({
    total: 2,
    withoutUsage: 1,
    groups: [
      { provider: "claude", agents: 2, usage, models: [{ model: "claude-opus-5-6", agents: 1 }] },
    ],
  });
  expect(ledger.readTree("open-parent")).toMatchObject({ total: 0 });
});

const THREAD = "01a2c12b-5415-7d13-baf8-440c33cc7bf6";
const CHILD_THREAD = "01a2c12b-5415-7d13-baf8-440c33cc7bf7";

function tokenCount(
  timestamp: string,
  total: number,
  last: { input: number; cached?: number; output: number },
) {
  const usage = {
    input_tokens: last.input,
    cached_input_tokens: last.cached ?? 0,
    output_tokens: last.output,
  };
  return {
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { ...usage, input_tokens: total }, last_token_usage: usage },
    },
  };
}

test("reads an earlier Codex agent's rollout and its subagents' once, in the background", async () => {
  const { start, storeBefore, writeRollout } = setUp();
  storeBefore([
    record("root"),
    record("codex", {
      ...under("root"),
      provider: "codex",
      persistence: { provider: "codex", sessionId: THREAD },
    }),
  ]);
  const model = { timestamp: DAY_ONE, type: "turn_context", payload: { model: "gpt-a" } };
  const repeated = tokenCount("2026-12-01T10:01:00.000Z", 100, { input: 1_000_000, output: 0 });
  writeRollout(THREAD, [
    { timestamp: DAY_ONE, type: "session_meta", payload: { id: THREAD } },
    model,
    // From before the agent imported the thread.
    tokenCount("2026-11-30T10:00:00.000Z", 50, { input: 7, output: 7 }),
    // A prompt this long costs the higher rates: 0.6M × $4 + 0.4M × $2 cached.
    tokenCount("2026-12-01T10:00:30.000Z", 99, { input: 1_000_000, cached: 400_000, output: 0 }),
    repeated,
    { ...repeated, timestamp: "2026-12-01T10:02:00.000Z" },
    '{"timestamp":"2026-12-01T10:03:00.000Z","type":"event_msg","payload":{"type":"token_count",',
    // Reported live by the daemon that records usage.
    tokenCount("2999-01-01T00:00:00.000Z", 200, { input: 9, output: 9 }),
  ]);
  writeRollout(CHILD_THREAD, [
    { timestamp: DAY_ONE, type: "session_meta", payload: { parent_thread_id: THREAD } },
    model,
    tokenCount("2026-12-01T10:01:00.000Z", 5, { input: 100_000, output: 100_000 }),
  ]);

  const { ledger } = start();
  const shown: CodexUsage[] = [];
  ledger.onCodexUsage((_agentId, usage) => shown.push(usage));
  expect(ledger.readTree("root")).toMatchObject({ total: 1, withoutUsage: 1 });
  await ledger.settled();

  const usage = { inputTokens: 1_700_000, outputTokens: 100_000, costUsd: 3.2 + 4 + 1.2 };
  expect(ledger.readTree("root")).toMatchObject({
    withoutUsage: 0,
    groups: [{ provider: "codex", agents: 1, models: [{ model: "gpt-a", agents: 1 }] }],
    totals: { ...usage, costUsd: expect.closeTo(usage.costUsd, 9) },
  });
  expect(shown).toHaveLength(1);
  expect(shown[0]?.lastReply).toMatchObject({ input: 1_000_000, cacheRead: 0 });
  await ledger.settled();
  expect(ledger.readTree("root")?.totals.inputTokens).toBe(usage.inputTokens);
});

test("a fork counts its own requests only, and a rewound agent what it did before the fork", async () => {
  const { start, storeBefore, writeRollout } = setUp();
  // The ids say when a thread or turn began: `at` seconds after the agent's creation.
  const time = (at: number) => new Date(Date.parse(DAY_ONE) + at * 1000).toISOString();
  const id = (at: number, last: string) => {
    const began = Date.parse(time(at)).toString(16).padStart(12, "0");
    return `${began.slice(0, 8)}-${began.slice(8)}-7000-8000-00000000000${last}`;
  };
  const [original, rewound, subagent] = [id(1, "a"), id(100, "b"), id(200, "c")] as const;
  const meta = (at: number, payload: object) => ({
    timestamp: time(at),
    type: "session_meta",
    payload,
  });
  const turn = (at: number, turnId: string) => ({
    timestamp: time(at),
    type: "event_msg",
    payload: { type: "task_started", turn_id: turnId },
  });
  const request = (at: number, total: number, input: number) =>
    tokenCount(time(at), total, { input, output: 0 });
  const randomTurnId = "ffffffff-9109-4d66-9638-9dd42d45ddf3";

  storeBefore([
    record("codex", {
      provider: "codex",
      persistence: { provider: "codex", sessionId: rewound },
    }),
  ]);
  writeRollout(original, [
    meta(1, { id: original }),
    turn(2, id(2, "1")),
    request(3, 1, 1),
    turn(4, randomTurnId),
    request(5, 11, 10),
    // Someone went on with the original after the fork.
    turn(150, id(150, "2")),
    request(151, 1_000_011, 1_000_000),
  ]);
  writeRollout(rewound, [
    meta(100, { id: rewound, forked_from_id: original }),
    meta(100, { id: original }),
    turn(100, id(2, "1")),
    request(100, 1, 1),
    turn(100, randomTurnId),
    request(100, 11, 10),
    turn(101, id(101, "3")),
    request(102, 111, 100),
  ]);
  writeRollout(subagent, [
    meta(200, { id: subagent, forked_from_id: rewound, parent_thread_id: rewound }),
    meta(200, { id: rewound, forked_from_id: original }),
    turn(200, id(101, "3")),
    request(200, 111, 100),
    turn(200, id(200, "4")),
    request(201, 1_111, 1_000),
  ]);
  const { ledger } = start();
  ledger.readTree("codex");
  await ledger.settled();
  expect(ledger.readTree("codex")?.own?.inputTokens).toBe(1_111);
});

test("prices Codex requests by tier and speed, and counts tokens of a model without a price", async () => {
  let asked = 0;
  const { ledger, store } = setUp().start({
    fetchPriceCatalog: async () => {
      asked += 1;
      return PRICES;
    },
  });
  store(record("codex", { provider: "codex" }));
  const cost = async (request: SpentUsage, serviceTier: string | null) => {
    const before = ledger.readTree("codex")?.own?.costUsd ?? 0;
    await ledger.record("codex", {
      type: "usage_spent",
      provider: "codex",
      spent: [request],
      openAi: { serviceTier, lastReply: null },
    });
    return (ledger.readTree("codex")?.own?.costUsd ?? 0) - before;
  };
  expect(await cost(spent("gpt-new", 100_000, 0, null), null)).toBe(0);
  expect(ledger.readTree("codex")?.own).toEqual({
    inputTokens: 100_000,
    outputTokens: 0,
    costUsd: null,
  });
  expect(await cost(spent("gpt-a", 272_000, 100_000, null), "default")).toBeCloseTo(1.544);
  expect(await cost(spent("gpt-a", 272_001, 100_000, null), "default")).toBeCloseTo(3.088);
  expect(await cost(spent("gpt-a", 100_000, 0, null), "priority")).toBeCloseTo(2);
  expect(asked).toBe(1);
});

test("without prices tokens still count, and rollouts wait until there are some", async () => {
  const { start, storeBefore, writeRollout } = setUp();
  storeBefore([
    record("old", { provider: "codex", persistence: { provider: "codex", sessionId: THREAD } }),
  ]);
  writeRollout(THREAD, [
    { timestamp: DAY_ONE, type: "session_meta", payload: { id: THREAD } },
    { timestamp: DAY_ONE, type: "turn_context", payload: { model: "gpt-a" } },
    tokenCount("2026-12-01T10:01:00.000Z", 5, { input: 100_000, output: 0 }),
  ]);
  const { ledger, store } = start({
    fetchPriceCatalog: async () => {
      throw new Error("offline");
    },
  });
  store(record("new", { provider: "codex" }));
  for (let request = 0; request < 2; request += 1) {
    await ledger.record("new", {
      type: "usage_spent",
      provider: "codex",
      spent: [spent("gpt-a", 10, 10, null)],
      openAi: { serviceTier: null, lastReply: null },
    });
  }
  expect(ledger.readTree("new")?.own).toEqual({ inputTokens: 20, outputTokens: 20, costUsd: null });
  ledger.readTree("old");
  await ledger.settled();
  expect(ledger.readTree("old")?.own).toBeNull();

  const { ledger: restarted } = start();
  restarted.readTree("old");
  await restarted.settled();
  expect(restarted.readTree("old")?.own?.costUsd).toBeCloseTo(0.2);
});

test("a child counts for the parent whose archiving detached it", () => {
  const { ledger, store } = setUp().start();
  store(record("root"));
  store(record("child", { labels: { [FORMER_PARENT_AGENT_ID_LABEL]: "root" } }));
  store(
    record("adopted", {
      labels: { [FORMER_PARENT_AGENT_ID_LABEL]: "root", [PARENT_AGENT_ID_LABEL]: "child" },
    }),
  );
  expect(ledger.readTree("root")?.levels).toEqual([1, 1]);
});

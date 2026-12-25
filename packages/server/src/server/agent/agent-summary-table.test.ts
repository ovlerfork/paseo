import path from "node:path";
import { expect, test } from "vitest";

import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type SchemaModule } from "../database/index.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "../test-utils/database.js";
import { AgentStorage, agentStorageSchema, type StoredAgentRecord } from "./agent-storage.js";
import {
  agentSummarySchema,
  type AgentSummaryBatch,
  type AgentSummaryPosition,
} from "./agent-summary-table.js";

function archivedRecord(id: string): StoredAgentRecord {
  const at = "2026-03-01T12:00:00.000Z";
  return {
    id,
    provider: "codex",
    cwd: "/work",
    workspaceId: "w",
    createdAt: at,
    updatedAt: at,
    archivedAt: at,
    lastStatus: "closed",
    labels: {},
    metadata: {},
  };
}

test("one home works with and without the summary index, and uses it once it is there", async () => {
  const home = createTempDirSync("agent-summaries-");
  const logger = createTestLogger();

  /** Starts a daemon that knows `modules`, archives an agent and lists what it finds. */
  async function start(modules: SchemaModule[], id: string) {
    const database = openDaemonDatabase({ path: path.join(home, "paseo.db"), modules, logger });
    const queries: RecordedQuery[] = [];
    const storage = new AgentStorage(path.join(home, "agents"), logger, {
      database: interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    });
    await storage.upsert(archivedRecord(id));
    queries.length = 0;
    const { archived } = await storage.listSummaryBatch({ after: null, limit: 10 });
    const plan = queries.flatMap((query) => queryPlan(database, query)).join("; ");
    database.close();
    return { ids: archived.map((row) => row.id).toSorted(), plan };
  }

  const covering = "COVERING INDEX idx_agents_archived_summary_json";
  const before = await start([agentStorageSchema], "a");
  expect(before.ids).toEqual(["a"]);
  expect(before.plan).not.toContain(covering);

  const upgraded = await start([agentStorageSchema, agentSummarySchema], "b");
  expect(upgraded.ids).toEqual(["a", "b"]);
  expect(upgraded.plan).toContain(covering);

  // An older daemon opens the same home and keeps the index up to date.
  expect((await start([agentStorageSchema], "c")).ids).toEqual(["a", "b", "c"]);
  const again = await start([agentStorageSchema, agentSummarySchema], "d");
  expect(again.ids).toEqual(["a", "b", "c", "d"]);
  expect(again.plan).toContain(covering);
});

test("replaces the index of the first version, which still opens the database afterwards", () => {
  const location = path.join(createTempDirSync("agent-summaries-"), "paseo.db");
  const logger = createTestLogger();
  const firstVersion: SchemaModule = {
    name: "agent_summaries",
    migrations: [
      {
        up: (sql) =>
          sql.exec("CREATE INDEX idx_agents_archived_summary ON agents (id, archived_at)"),
      },
    ],
  };
  const indexesAfter = (module: SchemaModule) => {
    const modules = [agentStorageSchema, module];
    const database = openDaemonDatabase({ path: location, modules, logger });
    const indexes = database.read((sql) =>
      sql.all<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE '%archived_summary%'",
      ),
    );
    database.close();
    return indexes.map((index) => index.name);
  };

  expect(indexesAfter(firstVersion)).toEqual(["idx_agents_archived_summary"]);
  expect(indexesAfter(agentSummarySchema)).toEqual(["idx_agents_archived_summary_json"]);
  expect(indexesAfter(firstVersion)).toEqual(["idx_agents_archived_summary_json"]);
});

test("batches meet each agent once, latest created first, also when several were created at once", async () => {
  const logger = createTestLogger();
  const modules = [agentStorageSchema, agentSummarySchema];
  const database = openDaemonDatabase({ path: ":memory:", modules, logger });
  const home = path.join(createTempDirSync("agent-summaries-"), "agents");
  const storage = new AgentStorage(home, logger, { database });
  const later = "2026-03-02T12:00:00.000Z";
  await storage.upsert({ ...archivedRecord("a"), createdAt: later });
  for (const id of ["b", "d", "f"]) await storage.upsert(archivedRecord(id));
  for (const id of ["c", "e", "g"]) {
    await storage.upsert({ ...archivedRecord(id), archivedAt: null });
  }

  const batches: string[][] = [];
  let after: AgentSummaryPosition | null = null;
  do {
    const batch: AgentSummaryBatch = await storage.listSummaryBatch({ after, limit: 1 });
    batches.push([...batch.archived, ...batch.active].map((agent) => agent.id).toSorted());
    after = batch.next;
  } while (after);
  expect(batches).toEqual([["a"], ["f", "g"], ["d", "e"], ["b", "c"], []]);
  database.close();
});

test("leaves out an archived record that does not fit the schema, like every other reader", async () => {
  const logger = createTestLogger();
  const location = path.join(createTempDirSync("agent-summaries-"), "paseo.db");
  const open = (modules: SchemaModule[]) => openDaemonDatabase({ path: location, modules, logger });
  // This one is there before the index is built.
  const textLabels = { ...archivedRecord("c"), labels: "text" } as unknown as StoredAgentRecord;
  let database = open([agentStorageSchema]);
  const openStorage = () =>
    new AgentStorage(path.join(createTempDirSync("agent-summaries-"), "agents"), logger, {
      database,
    });
  const listedIds = async (storage: AgentStorage) => {
    const { archived } = await storage.listSummaryBatch({ after: null, limit: 10 });
    const ids = archived.map((row) => row.id).toSorted();
    // A storage of its own reads the records from the database, not from what was just written.
    const read = await openStorage().getMany(["a", "b", "c"]);
    expect([...read.keys()].toSorted()).toEqual(ids);
    return ids;
    return ids;
  };
  // Valid JSON, and nothing a summary shows is wrong with it.
  const misfit = { ...archivedRecord("b"), lastError: 7 } as unknown as StoredAgentRecord;

  await openStorage().upsert(textLabels);
  database.close();
  database = open([agentStorageSchema, agentSummarySchema]);

  const writer = openStorage();
  await writer.upsert(archivedRecord("a"));
  expect(await listedIds(writer)).toEqual(["a"]);
  await writer.upsert(misfit);
  expect(await listedIds(writer)).toEqual(["a"]);

  const restarted = openStorage();
  expect(await listedIds(restarted)).toEqual(["a"]);
  await restarted.upsert(archivedRecord("b"));
  expect(await listedIds(restarted)).toEqual(["a", "b"]);
  database.close();
});

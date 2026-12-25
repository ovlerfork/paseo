import path from "node:path";
import { expect, test } from "vitest";

import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type SchemaModule } from "../database/index.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "../test-utils/database.js";
import { AgentStorage, agentStorageSchema, type StoredAgentRecord } from "./agent-storage.js";
import { agentSummarySchema } from "./agent-summary-table.js";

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
    const { archived } = await storage.listSummaryBatch({ after: "", limit: 10 });
    const plan = queries.flatMap((query) => queryPlan(database, query)).join("; ");
    database.close();
    return { ids: archived.map((row) => row.id), plan };
  }

  const covering = "COVERING INDEX idx_agents_archived_summary";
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

test("leaves out an archived record that does not fit the schema, like every other reader", async () => {
  const logger = createTestLogger();
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [agentStorageSchema, agentSummarySchema],
    logger,
  });
  const openStorage = () =>
    new AgentStorage(path.join(createTempDirSync("agent-summaries-"), "agents"), logger, {
      database,
    });
  const listedIds = async (storage: AgentStorage) => {
    const { archived } = await storage.listSummaryBatch({ after: "", limit: 10 });
    const ids = archived.map((row) => row.id);
    // A storage of its own reads the records from the database, not from what was just written.
    const read = await openStorage().getMany(["a", "b", "c"]);
    expect([...read.keys()].toSorted()).toEqual(ids);
    return ids;
  };
  // Valid JSON, and nothing a summary shows is wrong with it.
  const misfit = { ...archivedRecord("b"), lastError: 7 } as unknown as StoredAgentRecord;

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

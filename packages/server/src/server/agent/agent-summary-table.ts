import type { DaemonDatabase, SchemaModule } from "../database/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";

// A runtime value wins even when it is null, as `resolveEffectiveThinkingOptionId` reads it.
const THINKING_OPTION_ID =
  "CASE WHEN json_type(record_json, '$.runtimeInfo.thinkingOptionId') IS NULL " +
  "THEN json_extract(record_json, '$.config.thinkingOptionId') " +
  "ELSE json_extract(record_json, '$.runtimeInfo.thinkingOptionId') END";
// In the order `readArchivedAgentSummaries` takes them apart. SQLite answers from the index alone
// only when a query repeats this expression and the next one exactly.
const SUMMARY =
  "json_array(id, provider, cwd, workspace_id, title, last_status, background, created_at, " +
  "updated_at, last_activity_at, last_user_message_at, archived_at, " +
  "json_extract(record_json, '$.labels'), json_extract(record_json, '$.runtimeInfo.model'), " +
  `json_extract(record_json, '$.config.model'), ${THINKING_OPTION_ID})`;
// Without `json_valid`, one malformed record would fail the migration and keep the daemon down.
const LISTED =
  "archived_at IS NOT NULL AND internal = 0 AND workspace_id IS NOT NULL AND json_valid(record_json)";

/**
 * Holds what a listing shows of an archived agent as ready JSON, so listing the history neither
 * reads records of many kilobytes each nor puts their columns together. Unarchived agents are in
 * memory and left out, which keeps the writes of a running agent free of it. A schema of its own,
 * because an older daemon can use a database that has the index, and one without it gets it on
 * start.
 */
export const agentSummarySchema: SchemaModule = {
  name: "agent_summaries",
  migrations: [
    {
      // The columns after the summary only let SQLite check the WHERE without reading the table.
      up: (sql) =>
        sql.exec(
          "CREATE INDEX IF NOT EXISTS idx_agents_archived_summary ON agents (" +
            `id, ${SUMMARY}, archived_at, internal, workspace_id, json_valid(record_json)) ` +
            `WHERE ${LISTED}`,
        ),
    },
  ],
};

/** What a listing needs of an archived agent. */
export interface ArchivedAgentSummaryRow {
  id: string;
  provider: string;
  cwd: string;
  workspaceId: string;
  title: string | null;
  lastStatus: StoredAgentRecord["lastStatus"];
  background: number;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string | null;
  lastUserMessageAt: string | null;
  archivedAt: string;
  labels: Record<string, string> | null;
  runtimeModel: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

export interface AgentSummaryQuery {
  /** The id the previous batch ended with, or an empty string to start. */
  after: string;
  limit: number;
}

export interface AgentSummaryBatch {
  archived: ArchivedAgentSummaryRow[];
  active: StoredAgentRecord[];
  /** Where the next batch starts, or null when this one reached the end. */
  next: string | null;
}

/** The values of `SUMMARY`. */
type SummaryValues = [
  id: string,
  provider: string,
  cwd: string,
  workspaceId: string,
  title: string | null,
  lastStatus: StoredAgentRecord["lastStatus"],
  background: number,
  createdAt: string,
  updatedAt: string,
  lastActivityAt: string | null,
  lastUserMessageAt: string | null,
  archivedAt: string,
  labels: Record<string, string> | null,
  runtimeModel: string | null,
  model: string | null,
  thinkingOptionId: string | null,
];

/** The first `limit` archived agents after `after` in id order. */
export function readArchivedAgentSummaries(
  database: DaemonDatabase,
  query: AgentSummaryQuery,
): Pick<AgentSummaryBatch, "archived" | "next"> {
  const batch = database.read((sql) =>
    sql.get<{ summaries: string | null; size: number; last: string | null }>(
      "SELECT count(*) AS size, max(id) AS last, group_concat(summary) AS summaries FROM (" +
        `SELECT id, ${SUMMARY} AS summary FROM agents WHERE ${LISTED} AND id > ? ` +
        "ORDER BY id LIMIT ?)",
      query.after,
      query.limit,
    ),
  )!;
  const summaries: SummaryValues[] = JSON.parse(`[${batch.summaries ?? ""}]`);
  return {
    archived: summaries.map(toArchivedAgentSummaryRow),
    next: batch.size < query.limit ? null : batch.last,
  };
}

function toArchivedAgentSummaryRow([
  id,
  provider,
  cwd,
  workspaceId,
  title,
  lastStatus,
  background,
  createdAt,
  updatedAt,
  lastActivityAt,
  lastUserMessageAt,
  archivedAt,
  labels,
  runtimeModel,
  model,
  thinkingOptionId,
]: SummaryValues): ArchivedAgentSummaryRow {
  return {
    id,
    provider,
    cwd,
    workspaceId,
    title,
    lastStatus,
    background,
    createdAt,
    updatedAt,
    lastActivityAt,
    lastUserMessageAt,
    archivedAt,
    labels,
    runtimeModel,
    model,
    thinkingOptionId,
  };
}

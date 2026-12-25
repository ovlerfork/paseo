import type { DaemonDatabase, SchemaModule } from "../database/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";

// A runtime value wins even when it is null, as `resolveEffectiveThinkingOptionId` reads it.
const THINKING_OPTION_ID =
  "CASE WHEN json_type(record_json, '$.runtimeInfo.thinkingOptionId') IS NULL " +
  "THEN json_extract(record_json, '$.config.thinkingOptionId') " +
  "ELSE json_extract(record_json, '$.runtimeInfo.thinkingOptionId') END";
// `new Date(value).toISOString()`. The GLOB keeps out 'now', which SQLite refuses in an index.
const isoSql = (column: string) =>
  `iif(${column} GLOB '[0-9]*', strftime('%Y-%m-%dT%H:%M:%fZ', ${column}), NULL)`;
// The archived agent as an `AgentSummary`, with what `toAgentSummary` gives for its projected
// record. SQLite answers from the index alone only when a query repeats this expression and the
// next one exactly.
const SUMMARY =
  "json_object('id', id, 'provider', provider, 'cwd', cwd, 'workspaceId', workspace_id, " +
  "'title', title, 'model', json_extract(record_json, '$.config.model'), " +
  "'runtimeInfo', json_object('model', json_extract(record_json, '$.runtimeInfo.model')), " +
  "'effectiveThinkingOptionId', " +
  `nullif(trim(${THINKING_OPTION_ID}, char(9, 10, 13, 32)), ''), ` +
  "'status', last_status, " +
  `'createdAt', ifnull(${isoSql("created_at")}, created_at), ` +
  // The later of the two, as `resolveStoredAgentUpdatedAt` picks.
  `'updatedAt', max(ifnull(${isoSql("updated_at")}, updated_at), ` +
  `ifnull(${isoSql("last_activity_at")}, '')), ` +
  `'lastUserMessageAt', ${isoSql("last_user_message_at")}, 'archivedAt', archived_at, ` +
  "'background', json(iif(background, 'true', 'false')), " +
  // `json` fails on labels that are plain text, which would keep the daemon down too.
  "'labels', json(iif(json_type(record_json, '$.labels') = 'object', " +
  "json_extract(record_json, '$.labels'), '{}')))";
// Without `json_valid`, one malformed record would fail the migration and keep the daemon down.
const LISTED =
  "archived_at IS NOT NULL AND internal = 0 AND workspace_id IS NOT NULL AND json_valid(record_json)";

/**
 * Holds what a listing shows of an archived agent as the JSON a client gets, so listing the history
 * neither reads records of many kilobytes each nor takes them apart and writes them again.
 * Unarchived agents are in memory and left out, which keeps the writes of a running agent free of
 * it. A schema of its own, because an older daemon can use a database that has the index, and one
 * without it gets it on start.
 */
export const agentSummarySchema: SchemaModule = {
  name: "agent_summaries",
  migrations: [
    // Built `idx_agents_archived_summary`, which the next one replaces.
    { up: () => {} },
    {
      // The columns after the summary only let SQLite check the WHERE without reading the table.
      up: (sql) =>
        sql.exec(
          "DROP INDEX IF EXISTS idx_agents_archived_summary;" +
            "CREATE INDEX idx_agents_archived_summary_json ON agents (" +
            `created_at, id, workspace_id, provider, ${SUMMARY}, archived_at, internal, ` +
            `json_valid(record_json)) WHERE ${LISTED}`,
        ),
    },
  ],
};

/** Where an agent stands in a listing: the latest created comes first. */
export type AgentSummaryPosition = Pick<StoredAgentRecord, "createdAt" | "id">;

export function isListedAfter(agent: AgentSummaryPosition, other: AgentSummaryPosition): boolean {
  if (agent.createdAt !== other.createdAt) return agent.createdAt < other.createdAt;
  return agent.id < other.id;
}

/** An archived agent of a listing. */
export interface ArchivedAgentSummaryRow extends AgentSummaryPosition {
  workspaceId: string;
  provider: string;
  /** The agent as the JSON text of an `AgentSummary`. */
  summary: string;
}

export interface AgentSummaryQuery {
  /** What `next` of the previous batch was, or null to start. */
  after: AgentSummaryPosition | null;
  limit: number;
}

export interface AgentSummaryBatch {
  archived: ArchivedAgentSummaryRow[];
  active: StoredAgentRecord[];
  /** The last agent of this batch, or null when it reached the end. */
  next: AgentSummaryPosition | null;
}

/** The first `limit` archived agents after `after`, latest created first. */
export function readArchivedAgentSummaries(
  database: DaemonDatabase,
  { after, limit }: AgentSummaryQuery,
): Pick<AgentSummaryBatch, "archived" | "next"> {
  const archived = database.read((sql) =>
    sql.all<ArchivedAgentSummaryRow>(
      "SELECT created_at AS createdAt, id, workspace_id AS workspaceId, provider, " +
        `${SUMMARY} AS summary FROM agents WHERE ${LISTED} ` +
        `${after ? "AND (created_at, id) < (?, ?) " : ""}ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...(after ? [after.createdAt, after.id] : []),
      limit,
    ),
  );
  return {
    archived,
    next: archived.length < limit ? null : archived[archived.length - 1]!,
  };
}

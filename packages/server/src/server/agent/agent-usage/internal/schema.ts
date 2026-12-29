import {
  FORMER_PARENT_AGENT_ID_LABEL,
  PARENT_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { SchemaModule, WriteSql } from "../../../database/index.js";
import { resolveObservedClaudeModelId } from "../../providers/claude/models.js";
import { parseMetricCost, parseTokenPair } from "../../providers/metrics.js";

const label = (name: string) => `json_extract(record_json, '$.labels."${name}"')`;
/**
 * The agent an agent was started by. SQLite answers from the index alone only when a query repeats
 * this expression exactly. Without `json_valid`, one malformed record would fail the migration.
 */
export const PARENT_SQL =
  "CASE WHEN json_valid(record_json) THEN " +
  `ifnull(${label(PARENT_AGENT_ID_LABEL)}, ${label(FORMER_PARENT_AGENT_ID_LABEL)}) END`;

const TABLES = `
CREATE INDEX idx_agents_parent ON agents (${PARENT_SQL}, id, provider);

CREATE TABLE agent_usage (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL, -- '' when the provider did not say
  input_tokens INTEGER, -- neither read from the cache nor written to it
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  cost_usd REAL,
  PRIMARY KEY (agent_id, provider, model)
) WITHOUT ROWID;

-- Codex agents from before usage was recorded: their rollouts still have to be read, from the
-- agent's creation to \`until\`.
CREATE TABLE agent_usage_unread_rollouts (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  since TEXT NOT NULL,
  until TEXT NOT NULL
) WITHOUT ROWID;
`;

/** Agents from before usage was recorded keep what their popover showed, which is rounded. */
function importShownMetrics(sql: WriteSql): void {
  const rows = sql.all<{ id: string; provider: string; model: string | null; metrics: string }>(
    "SELECT id, provider, coalesce(json_extract(record_json, '$.runtimeInfo.model'), " +
      "json_extract(record_json, '$.config.model')) AS model, " +
      "json_extract(record_json, '$.sessionMetrics') AS metrics FROM agents " +
      "WHERE json_valid(record_json) AND json_type(record_json, '$.sessionMetrics') = 'array'",
  );
  for (const row of rows) {
    const metrics = JSON.parse(row.metrics) as { label?: unknown; value?: unknown }[];
    const shown = (name: string) => {
      const value = metrics.find((metric) => metric.label === name)?.value;
      return typeof value === "string" ? value : "";
    };
    const tokens = parseTokenPair(shown("Tokens"));
    const costUsd = parseMetricCost(shown("Cost"));
    if (!tokens && costUsd === null) continue;
    const model = row.provider === "claude" ? resolveObservedClaudeModelId(row.model) : row.model;
    sql.run(
      "INSERT INTO agent_usage (agent_id, provider, model, input_tokens, output_tokens, cost_usd) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
      row.id,
      row.provider,
      model ?? "",
      tokens?.input ?? null,
      tokens?.output ?? null,
      costUsd,
    );
  }
}

/**
 * Archiving a parent used to take the parent label off children it did not archive. The receipt
 * of an agent's creation still has it. An unarchived parent means someone detached the agent.
 */
function restoreFormerParents(sql: WriteSql): void {
  const hasReceipts = sql.get(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'creation_receipts'",
  );
  if (!hasReceipts) return;
  const parent = `$.labels."${PARENT_AGENT_ID_LABEL}"`;
  const rows = sql.all<{ id: string; parentId: string }>(
    "SELECT child.id AS id, parent.id AS parentId FROM (" +
      "SELECT json_extract(snapshot_json, '$.agentId') AS id, " +
      "json_extract(snapshot_json, '$.agent.labels.\"' || ? || '\"') AS parent_id " +
      "FROM creation_receipts WHERE kind = 'agent' AND json_valid(snapshot_json)) AS receipt " +
      "CROSS JOIN agents AS child ON child.id = receipt.id " +
      "CROSS JOIN agents AS parent ON parent.id = receipt.parent_id " +
      "WHERE parent.archived_at IS NOT NULL AND json_valid(child.record_json) " +
      "AND json_extract(child.record_json, ?) IS NULL",
    PARENT_AGENT_ID_LABEL,
    parent,
  );
  for (const row of rows) {
    sql.run(
      "UPDATE agents SET record_json = json_set(record_json, ?, ?) WHERE id = ?",
      `$.labels."${FORMER_PARENT_AGENT_ID_LABEL}"`,
      row.parentId,
      row.id,
    );
  }
}

function noteUnreadRollouts(sql: WriteSql): void {
  sql.run(
    "INSERT INTO agent_usage_unread_rollouts (agent_id, thread_id, since, until) " +
      "SELECT id, json_extract(record_json, '$.persistence.sessionId'), created_at, ? FROM agents " +
      "WHERE provider = 'codex' AND json_valid(record_json) " +
      "AND json_extract(record_json, '$.persistence.sessionId') IS NOT NULL",
    new Date().toISOString(),
  );
}

/** A schema of its own, because an older daemon can use a database that has it. */
export const agentUsageSchema: SchemaModule = {
  name: "agent_usage",
  migrations: [
    {
      up: (sql) => {
        restoreFormerParents(sql);
        sql.exec(TABLES);
        importShownMetrics(sql);
        noteUnreadRollouts(sql);
      },
    },
  ],
};

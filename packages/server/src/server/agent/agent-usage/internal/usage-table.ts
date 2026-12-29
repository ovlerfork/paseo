import type { AgentTreeUsageGetResponseMessage, AgentUsageAmounts } from "../../../messages.js";
import type { DaemonDatabase, WriteSql } from "../../../database/index.js";
import type { SpentUsage } from "../../agent-sdk-types.js";
import { PARENT_SQL } from "./schema.js";

export type AgentTreeUsage = Omit<
  AgentTreeUsageGetResponseMessage["payload"],
  "requestId" | "agentId" | "error"
>;

/** A Codex agent whose use from `since` to `until` is only in its rollout. */
export interface UnreadRollout {
  agentId: string;
  threadId: string;
  since: string;
  until: string;
}

interface AgentRow {
  id: string;
  provider: string;
}

interface UsageRow extends AgentUsageAmounts {
  agentId: string;
  provider: string;
  model: string;
}

const NOTHING_KNOWN: AgentUsageAmounts = { inputTokens: null, outputTokens: null, costUsd: null };

const AMOUNTS =
  "sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens, sum(cost_usd) AS costUsd";

function plus(a: number | null, b: number | null): number | null {
  return a === null || b === null ? (a ?? b) : a + b;
}

function sum(rows: readonly AgentUsageAmounts[]): AgentUsageAmounts {
  return rows.reduce<AgentUsageAmounts>(
    (total, row) => ({
      inputTokens: plus(total.inputTokens, row.inputTokens),
      outputTokens: plus(total.outputTokens, row.outputTokens),
      costUsd: plus(total.costUsd, row.costUsd),
    }),
    NOTHING_KNOWN,
  );
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

function add(sql: WriteSql, agentId: string, provider: string, spent: readonly SpentUsage[]) {
  for (const { model, tokens, costUsd } of spent) {
    // An agent that was deleted meanwhile, or is internal and never stored, has no row to add to.
    sql.run(
      "INSERT INTO agent_usage (agent_id, provider, model, input_tokens, output_tokens, " +
        "cache_read_tokens, cache_write_tokens, cost_usd) " +
        "SELECT id, ?, ?, ?, ?, ?, ?, ? FROM agents WHERE id = ? " +
        "ON CONFLICT (agent_id, provider, model) DO UPDATE SET " +
        "input_tokens = ifnull(input_tokens, 0) + excluded.input_tokens, " +
        "output_tokens = ifnull(output_tokens, 0) + excluded.output_tokens, " +
        "cache_read_tokens = ifnull(cache_read_tokens, 0) + excluded.cache_read_tokens, " +
        "cache_write_tokens = ifnull(cache_write_tokens, 0) + excluded.cache_write_tokens, " +
        "cost_usd = CASE WHEN excluded.cost_usd IS NULL THEN cost_usd " +
        "ELSE ifnull(cost_usd, 0) + excluded.cost_usd END",
      provider,
      model ?? "",
      tokens.input,
      tokens.output,
      tokens.cacheRead,
      tokens.cacheWrite,
      // Providers report 0 for a model they have no price for.
      costUsd || null,
      agentId,
    );
  }
}

export class AgentUsageTable {
  constructor(private readonly database: DaemonDatabase) {}

  add(agentId: string, provider: string, spent: readonly SpentUsage[]): void {
    this.database.write((sql) => add(sql, agentId, provider, spent));
  }

  /** What the agent used with one provider. */
  readAgent(agentId: string, provider: string): AgentUsageAmounts {
    return this.database.read(
      (sql) =>
        sql.get<AgentUsageAmounts>(
          `SELECT ${AMOUNTS} FROM agent_usage WHERE agent_id = ? AND provider = ?`,
          agentId,
          provider,
        ) ?? NOTHING_KNOWN,
    );
  }

  /** Reads the index and the usage rows only, never a record. Null for an unknown agent. */
  readTree(agentId: string): { usage: AgentTreeUsage; unread: UnreadRollout[] } | null {
    return this.database.read((sql) => {
      if (!sql.get("SELECT 1 FROM agents WHERE id = ?", agentId)) return null;
      const seen = new Set([agentId]);
      const below: AgentRow[] = [];
      const levels: number[] = [];
      for (let parents = [agentId]; parents.length > 0; ) {
        const children = sql
          .all<AgentRow>(
            `SELECT id, provider FROM agents WHERE ${PARENT_SQL} IN (SELECT value FROM json_each(?))`,
            JSON.stringify(parents),
          )
          // Labels can name a parent that is below the agent itself.
          .filter((child) => !seen.has(child.id));
        parents = children.map((child) => child.id);
        for (const id of parents) seen.add(id);
        below.push(...children);
        if (children.length > 0) levels.push(children.length);
      }
      const ids = JSON.stringify([...seen]);
      const rows = sql.all<UsageRow>(
        "SELECT agent_id AS agentId, provider, model, input_tokens AS inputTokens, " +
          "output_tokens AS outputTokens, cost_usd AS costUsd FROM agent_usage " +
          "WHERE agent_id IN (SELECT value FROM json_each(?))",
        ids,
      );
      const unread = sql.all<UnreadRollout>(
        "SELECT agent_id AS agentId, thread_id AS threadId, since, until " +
          "FROM agent_usage_unread_rollouts WHERE agent_id IN (SELECT value FROM json_each(?))",
        ids,
      );
      const own = rows.filter((row) => row.agentId === agentId);
      const usage = summarize(
        below,
        rows.filter((row) => row.agentId !== agentId),
      );
      return {
        usage: { total: below.length, levels, ...usage, own: own.length > 0 ? sum(own) : null },
        unread,
      };
    });
  }

  readUnread(agentId: string): UnreadRollout | null {
    return (
      this.database.read((sql) =>
        sql.get<UnreadRollout>(
          "SELECT agent_id AS agentId, thread_id AS threadId, since, until " +
            "FROM agent_usage_unread_rollouts WHERE agent_id = ?",
          agentId,
        ),
      ) ?? null
    );
  }

  /** Adds what a rollout held, once. */
  addRollout(agentId: string, spent: readonly SpentUsage[]): void {
    this.database.write((sql) => {
      const { changes } = sql.run(
        "DELETE FROM agent_usage_unread_rollouts WHERE agent_id = ?",
        agentId,
      );
      if (changes > 0) add(sql, agentId, "codex", spent);
    });
  }
}

/** An agent without usage counts for the provider it runs on. */
function summarize(
  agents: readonly AgentRow[],
  rows: readonly UsageRow[],
): Pick<AgentTreeUsage, "withoutUsage" | "groups" | "totals"> {
  const withUsage = new Set(rows.map((row) => row.agentId));
  const without = agents.filter((agent) => !withUsage.has(agent.id));
  const agentsByProvider = groupBy(
    [...rows.map((row) => ({ id: row.agentId, provider: row.provider })), ...without],
    (agent) => agent.provider,
  );
  const rowsByProvider = groupBy(rows, (row) => row.provider);
  const groups = Array.from(agentsByProvider, ([provider, members]) => {
    const used = rowsByProvider.get(provider) ?? [];
    const models = Array.from(
      groupBy(used, (row) => row.model),
      ([model, ofModel]) => ({ model, agents: ofModel.length, usage: sum(ofModel) }),
    );
    return {
      provider,
      agents: new Set(members.map((agent) => agent.id)).size,
      usage: sum(used),
      models: models.sort(byUse),
    };
  });
  return { withoutUsage: without.length, groups: groups.sort(byUse), totals: sum(rows) };
}

interface Used {
  agents: number;
  usage: AgentUsageAmounts;
}

/** The most expensive first. */
function byUse(a: Used, b: Used): number {
  return (b.usage.costUsd ?? 0) - (a.usage.costUsd ?? 0) || b.agents - a.agents;
}

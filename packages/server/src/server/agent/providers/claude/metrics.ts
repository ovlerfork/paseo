import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentMetric, SpentUsage } from "../../agent-sdk-types.js";
import { formatMetricDuration } from "../metrics.js";
import { type ClaudeModelTotals, readClaudeModelUsage } from "./cost-state.js";
import { resolveObservedClaudeModelId } from "./models.js";
import { cacheMetric, costMetric, type MeasuredTokens, tokensMetric } from "../turn-metrics.js";

/**
 * Turn and session metrics from Claude Code's result message, which ends every turn.
 * Transcripts do not record results, so replayed history has no turn metrics.
 */

function amount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function duration(label: string, ms: number | null): AgentMetric[] {
  const value = ms === null ? null : formatMetricDuration(ms);
  return value ? [{ label, value }] : [];
}

/** The main loop's tokens for the turn; subagents and side calls are not included. */
function turnTokens(result: SDKResultMessage): MeasuredTokens | null {
  const usage = result.usage;
  const input = amount(usage?.input_tokens);
  const output = amount(usage?.output_tokens);
  if (input === null || output === null) return null;
  return {
    input,
    output,
    cacheRead: amount(usage.cache_read_input_tokens) ?? 0,
    cacheWrite: amount(usage.cache_creation_input_tokens) ?? 0,
  };
}

/** Every model the session called, subagents included, since the SDK started counting. */
function sessionTokens(result: SDKResultMessage): { input: number; output: number } | null {
  let input = 0;
  let output = 0;
  for (const usage of Object.values(result.modelUsage ?? {})) {
    const modelInput = amount(usage?.inputTokens);
    const modelOutput = amount(usage?.outputTokens);
    if (modelInput === null || modelOutput === null) return null;
    input += modelInput;
    output += modelOutput;
  }
  return { input, output };
}

export interface ClaudeResultMetrics {
  turn: AgentMetric[];
  /** Null for a result whose totals are not the session's: Claude zeroes them on a crash. */
  session: AgentMetric[] | null;
}

/**
 * Reads results in the order one query() reports them. The SDK reports cost as a
 * running total for the query, so a turn's cost is the change since the last result.
 */
export class ClaudeResultMeter {
  private totalCostUsd: number | null = null;
  /** The totals already counted as spent, or the ones a new query counts on from. */
  private counted: ClaudeModelTotals | Promise<ClaudeModelTotals> = new Map();

  /** A new query() may start its running total from a saved one, so no change is known yet. */
  queryStarted(restored: ClaudeModelTotals | Promise<ClaudeModelTotals> = new Map()): void {
    this.totalCostUsd = null;
    this.counted = restored;
  }

  /** What the session spent since the last result. Unlike a turn's cost, no result is left out. */
  async spent(result: SDKResultMessage): Promise<SpentUsage[]> {
    const totals = readClaudeModelUsage(result.modelUsage);
    // A crashed run reports nothing; keep counting from the last real totals.
    if (!totals || totals.size === 0) return [];
    const counted = this.counted;
    this.counted = totals;
    const before = await counted;
    // Totals that fell began again from nothing, for example in a Claude Code without them.
    const continues = Array.from(before).every(([model, { tokens }]) => {
      const now = totals.get(model)?.tokens;
      return now && now.input >= tokens.input && now.output >= tokens.output;
    });
    return Array.from(totals.values()).flatMap(({ model, tokens, costUsd }) => {
      const earlier = continues ? before.get(model!) : undefined;
      const spent = {
        input: tokens.input - (earlier?.tokens.input ?? 0),
        output: tokens.output - (earlier?.tokens.output ?? 0),
        cacheRead: tokens.cacheRead - (earlier?.tokens.cacheRead ?? 0),
        cacheWrite: tokens.cacheWrite - (earlier?.tokens.cacheWrite ?? 0),
      };
      if (Object.values(spent).every((count) => count === 0)) return [];
      return [
        {
          model: resolveObservedClaudeModelId(model),
          tokens: spent,
          costUsd: costUsd === null ? null : costUsd - (earlier?.costUsd ?? 0),
        },
      ];
    });
  }

  observe(result: SDKResultMessage, model: string | null): ClaudeResultMetrics {
    const total = amount(result.total_cost_usd);
    const previous = this.totalCostUsd;
    // A crashed run reports zero; keep counting from the last real total.
    if (total !== null && total > 0) this.totalCostUsd = total;
    const turnCost =
      total !== null && previous !== null && total >= previous ? total - previous : null;
    const tokens = turnTokens(result);
    const steps = amount(result.num_turns);
    const turn = [
      ...(model ? [{ label: "Model", value: model }] : []),
      ...duration("Elapsed", amount(result.duration_ms)),
      ...duration("Model time", amount(result.duration_api_ms)),
      ...duration("TTFT", "ttft_ms" in result ? amount(result.ttft_ms) : null),
      ...(steps !== null && steps > 1 ? [{ label: "Steps", value: String(steps) }] : []),
      ...(tokens ? [...tokensMetric(tokens), ...cacheMetric(tokens, "Cache")] : []),
      ...costMetric(turnCost),
    ];
    if (result.subtype !== "success") return { turn, session: null };
    const totals = sessionTokens(result);
    return {
      turn,
      session: [
        ...(totals ? tokensMetric(totals) : []),
        ...(tokens ? cacheMetric(tokens, "Cache (last turn)") : []),
        ...costMetric(total),
      ],
    };
  }
}

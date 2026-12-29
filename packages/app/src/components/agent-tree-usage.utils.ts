import type { AgentTreeUsagePayload } from "@getpaseo/client/internal/daemon-client";
import type { AgentUsageAmounts } from "@getpaseo/protocol/messages";

export const UNKNOWN_AMOUNT = "—";

// The two formats below are the ones the daemon writes into the session's own Tokens and Cost
// rows, so the rows compare.
function formatTokens(tokens: number | null): string {
  if (tokens === null) return UNKNOWN_AMOUNT;
  const count = Math.round(tokens);
  if (count < 1000) return String(count);
  const tenthsOfThousands = Math.round(count / 100);
  if (tenthsOfThousands < 10_000) return `${(tenthsOfThousands / 10).toFixed(1)}K`;
  return `${(Math.round(count / 100_000) / 10).toFixed(1)}M`;
}

export function formatTreeTokens({ inputTokens, outputTokens }: AgentUsageAmounts): string {
  if (inputTokens === null && outputTokens === null) return UNKNOWN_AMOUNT;
  return `${formatTokens(inputTokens)} ↑ · ${formatTokens(outputTokens)} ↓`;
}

export function formatTreeCost(usd: number | null): string {
  if (usd === null) return UNKNOWN_AMOUNT;
  if (usd === 0) return "$0.00";
  if (usd < 0.0005) return "<$0.001";
  // 0.9995 is where three decimals would round up to "$1.000".
  return usd < 0.9995 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

/** The session's cost and its agents' together, or null while either is unknown. */
export function totalWithSession({ totals, own }: AgentTreeUsagePayload): number | null {
  if (totals.costUsd === null || !own || own.costUsd === null) return null;
  return totals.costUsd + own.costUsd;
}

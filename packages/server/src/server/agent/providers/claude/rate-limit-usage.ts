import {
  toneFromUsedPct,
  windowFromUsedPct,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

interface WindowSpec {
  id: string;
  label: string;
  shortLabel: string;
  summary?: boolean;
  durationSeconds: number;
}

/** The usage source id the built-in `plugins/claude-usage-source` registers. */
export const CLAUDE_USAGE_SOURCE_ID = "claude";

// Event window names mapped to the canonical window metadata `plugins/claude-usage-source`
// gives the same limits (UNSCOPED_WINDOWS).
const WINDOW_SPECS: Record<string, WindowSpec> = {
  five_hour: {
    id: "five_hour",
    label: "Session",
    shortLabel: "5h",
    summary: true,
    durationSeconds: 5 * 3600,
  },
  seven_day: {
    id: "weekly",
    label: "Weekly",
    shortLabel: "wk",
    summary: true,
    durationSeconds: 7 * 86400,
  },
};

// The weekly limits some models have to themselves, which the event names only by an opaque scope
// id: the first 12 hex digits of the SHA-256 of `usage_scope:<model>`, here `usage_scope:fable`.
// The window is the one the usage source builds from the API's name for the same limit. A limit
// with an id not listed here is left out rather than shown under a guessed name.
const MODEL_SCOPE_SPECS: Record<string, WindowSpec> = {
  "264d05e766ec": {
    id: "weekly_model_fable",
    label: "Weekly \u00b7 Fable",
    shortLabel: "wk Fable",
    durationSeconds: 7 * 86400,
  },
};

const RateLimitWindowSchema = z.object({
  utilization: z.number().finite().optional(),
  resetsAt: z.number().finite().optional(),
});

const ModelScopeSchema = z.object({
  utilization: z.number().finite(),
  resets_at: z.number().finite().optional(),
});

// `unifiedWindows` and `usageScopes` are not in the SDK's SDKRateLimitInfo type, so they are read
// leniently: a missing or reshaped `unifiedWindows` entry falls back to the top-level window the
// event names. In `usageScopes`, `claimed` is the limit the request itself counted toward and
// `others` holds the rest by scope id.
const RateLimitInfoSchema = z.object({
  rateLimitType: z.string().optional(),
  utilization: z.number().finite().optional(),
  resetsAt: z.number().finite().optional(),
  unifiedWindows: z.record(z.string(), z.unknown()).optional(),
  usageScopes: z
    .object({
      claimed: z.looseObject({ usage_scope: z.string() }).optional().catch(undefined),
      others: z.record(z.string(), z.unknown()).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/**
 * The usage windows a `rate_limit_event`'s `rate_limit_info` carries, in the Claude usage source's
 * canonical window format. Empty when the event names no utilization; null when it is not an object
 * of the expected shape at all.
 */
export function readClaudeRateLimitUsage(info: unknown): UsageWindow[] | null {
  const parsed = RateLimitInfoSchema.safeParse(info);
  if (!parsed.success) return null;
  const windows = new Map<string, UsageWindow>();
  for (const [name, raw] of Object.entries(parsed.data.unifiedWindows ?? {})) {
    const spec = WINDOW_SPECS[name];
    const window = RateLimitWindowSchema.safeParse(raw);
    if (!spec || !window.success || window.data.utilization === undefined) continue;
    windows.set(spec.id, observedWindow(spec, window.data.utilization, window.data.resetsAt));
  }
  const { rateLimitType, utilization, resetsAt } = parsed.data;
  const topLevelSpec = rateLimitType ? WINDOW_SPECS[rateLimitType] : undefined;
  if (topLevelSpec && utilization !== undefined && !windows.has(topLevelSpec.id)) {
    windows.set(topLevelSpec.id, observedWindow(topLevelSpec, utilization, resetsAt));
  }
  const { claimed, others } = parsed.data.usageScopes ?? {};
  const scopes = Object.entries(others ?? {});
  if (claimed) scopes.push([claimed.usage_scope, claimed]);
  for (const [scope, raw] of scopes) {
    const spec = MODEL_SCOPE_SPECS[scope];
    const window = ModelScopeSchema.safeParse(raw);
    if (!spec || !window.success) continue;
    windows.set(spec.id, observedWindow(spec, window.data.utilization, window.data.resets_at));
  }
  return [...windows.values()];
}

// The event reports utilization as a 0-1 fraction and resets in epoch seconds; the usage
// endpoint, and so the report, uses percent and ISO timestamps.
function observedWindow(
  spec: WindowSpec,
  utilization: number,
  resetsAt: number | undefined,
): UsageWindow {
  const usedPct = Math.round(utilization * 10_000) / 100;
  return windowFromUsedPct({
    ...spec,
    utilizationPct: usedPct,
    resetsAt: resetsAt === undefined ? null : new Date(resetsAt * 1000).toISOString(),
    tone: toneFromUsedPct(usedPct),
  });
}

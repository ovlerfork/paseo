import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { unavailable, type UsageReport, type UsageWindow } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { UsageInput } from "../shared/input.js";
import { readJson } from "./stores.js";

/** Written by the daemon, see `usage-sources/claude-agent-reports.ts` in the server package. */
export const AGENT_REPORTS_FILE = "agent-reports.json";

const AgentReportsSchema = z.record(
  z.string(),
  z.object({ observedAt: z.string(), windows: z.array(z.custom<UsageWindow>()) }),
);

/**
 * When the login's config directory got the long-lived token that Claude Code signs in with instead
 * of the stored login, or null without one. The usage API does not accept that token, so the file is
 * never opened.
 */
export async function longLivedTokenSince(input: UsageInput): Promise<number | null> {
  if (input.route.store !== "claude") return null;
  try {
    const file = await stat(join(dirname(input.route.path), ".long-lived-token"));
    return file.isFile() && file.size > 0 ? file.mtimeMs : null;
  } catch {
    return null;
  }
}

/**
 * The usage agents last reported while signed in with the long-lived token; null without a token.
 * Reports from before the token may belong to another account and do not count.
 */
export async function reportFromAgents(
  input: UsageInput,
  reportsFile: string | undefined,
  now: number,
): Promise<UsageReport | null> {
  const since = await longLivedTokenSince(input);
  if (since === null || !("path" in input.route)) return null;
  const reports = AgentReportsSchema.safeParse(reportsFile ? await readJson(reportsFile) : null);
  const reported = reports.success ? reports.data[input.route.path] : undefined;
  if (!reported || Date.parse(reported.observedAt) < since)
    return unavailable({
      kind: "no_quota",
      detail:
        "No Claude agent has reported usage yet. It shows here after an agent finishes a turn.",
    });
  const windows = reported.windows.filter(
    ({ resetsAt }) => !resetsAt || Date.parse(resetsAt) > now,
  );
  if (windows.length === 0)
    return unavailable({
      kind: "no_quota",
      detail:
        "No Claude agent has reported usage since the limits reset. It shows here after an agent finishes a turn.",
    });
  return { status: "available", observedAt: reported.observedAt, windows };
}

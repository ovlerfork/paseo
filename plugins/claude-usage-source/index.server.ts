import type { PluginServerContext } from "@getpaseo/plugin/server";
import { join } from "node:path";
import { inputSchema, type UsageInput } from "./shared/input.js";
import { AGENT_REPORTS_FILE } from "./server/agent-reports.js";
import { discover, fetchUsage } from "./server/usage.js";

const CLAUDE_USAGE_CACHE_TTL_MS = 15 * 60_000;

export default function contribute(server: PluginServerContext) {
  const agentReportsFile = join(server.dataDir, AGENT_REPORTS_FILE);
  server.registerUsageSource({
    id: "claude",
    label: "Claude",
    icon: "icon.svg",
    provider: "claude",
    providers: ["claude", "pi"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "PI_CODING_AGENT_DIR"],
    cacheTtlMs: CLAUDE_USAGE_CACHE_TTL_MS,
    input: inputSchema,
    discover: (scope) => discover(scope),
    fetch: (input: UsageInput) => fetchUsage(input, fetch, { agentReportsFile }),
  });
  return () => {};
}

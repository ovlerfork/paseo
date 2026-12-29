import { useHostQuery } from "@/data/host-query";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";

// Running agents' numbers move while the details are open.
const REFETCH_INTERVAL_MS = 5_000;

/**
 * The tokens and cost of the agents below a session. Asked while the caller is mounted, so only
 * while the context window details are open; the last answer stays for the next opening.
 */
export function useAgentTreeUsage(serverId: string, agentId: string) {
  // COMPAT(agentTreeUsage): added in v0.23.0, remove gate after 2027-06-29.
  const supported = useHostFeature(serverId, "agentTreeUsage");
  const query = useHostQuery({
    serverId,
    queryKey: ["agentTreeUsage", serverId, agentId] as const,
    read: (client) => client.getAgentTreeUsage(agentId),
    enabled: supported,
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: Infinity,
    refetchInterval: REFETCH_INTERVAL_MS,
    retry: false,
  });
  // Until the first answer, only an agent the app already knows to have agents below it holds
  // room for the block.
  const expected = useSessionStore((state) => {
    if (!supported || query.data) return false;
    for (const agent of state.sessions[serverId]?.agents.values() ?? []) {
      if (agent.parentAgentId === agentId) return true;
    }
    return false;
  });
  return { usage: supported ? query.data : undefined, expected, failed: query.isError };
}

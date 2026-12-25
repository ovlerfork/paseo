import type {
  AgentSnapshotPayload,
  AgentSummariesFilter,
  AgentSummary,
} from "@getpaseo/protocol/messages";
import type { CommandError } from "../output/index.js";
import { matchAgents, type connectToDaemon } from "./client.js";

type DaemonClient = Awaited<ReturnType<typeof connectToDaemon>>;
type FetchAgentsOptions = NonNullable<Parameters<DaemonClient["fetchAgents"]>[0]>;

export interface AgentDirectoryClient {
  fetchAgents(options?: FetchAgentsOptions): Promise<{
    entries: { agent: AgentSnapshotPayload }[];
    pageInfo: { nextCursor: string | null };
  }>;
}

export interface AgentLookupClient extends AgentDirectoryClient {
  fetchAgent(options: { agentId: string }): Promise<{
    agent: AgentSnapshotPayload;
  } | null>;
}

export interface AgentSummariesClient {
  listAgentSummaries(
    onAgents: (agents: AgentSummary[]) => void,
    filter?: AgentSummariesFilter,
  ): Promise<void>;
  getLastServerInfoMessage(): {
    features?: { agentSummaries?: boolean; agentSummariesFilter?: boolean } | null;
  } | null;
}

/** What finding an agent by name needs, on top of looking one up. */
export interface AgentNameLookupClient extends AgentLookupClient, AgentSummariesClient {}

const FULL_AGENT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type AgentSelection = { kind: "id"; id: string } | { kind: "cwd"; cwd: string } | { kind: "all" };

export function parseAgentSelection(
  command: "stop" | "delete",
  id: string | undefined,
  { all, cwd }: { all?: boolean; cwd?: string },
): AgentSelection {
  const details = `Usage: paseo agent ${command} <id> | --all | --cwd <path>`;
  if (!id && !all && !cwd) {
    throw {
      code: "MISSING_ARGUMENT",
      message: "Agent ID required unless --all or --cwd is specified",
      details,
    } satisfies CommandError;
  }
  if ([id !== undefined, all, cwd !== undefined].filter(Boolean).length > 1) {
    throw {
      code: "INVALID_OPTIONS",
      message: "Choose only one of an agent ID, --all or --cwd.",
      details,
    } satisfies CommandError;
  }
  if (id) return { kind: "id", id };
  if (cwd) return { kind: "cwd", cwd };
  return { kind: "all" };
}

type UpdatedAgent = Pick<AgentSummary, "id" | "updatedAt">;

export function compareAgentsByUpdate(a: UpdatedAgent, b: UpdatedAgent): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id);
}

/** Latest created first, the order `fetchAllAgents` reads them in. */
function compareAgentsByCreation(a: AgentSummary, b: AgentSummary): number {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id);
}

/** Read the complete directory without agents moving between pages as they update. */
export async function fetchAllAgents(
  client: AgentDirectoryClient,
  options: Omit<FetchAgentsOptions, "page" | "sort" | "subscribe"> = {},
): Promise<AgentSnapshotPayload[]> {
  const agents: AgentSnapshotPayload[] = [];
  let cursor: string | undefined;
  // createdAt never changes, so agents cannot move past the cursor while the pages are read.
  do {
    const payload = await client.fetchAgents({
      ...options,
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    agents.push(...payload.entries.map((entry) => entry.agent));
    cursor = payload.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return agents;
}

/** The agents `filter` picks in the order of `fetchAllAgents`, or null when the daemon cannot. */
export async function fetchFilteredAgents(
  client: AgentSummariesClient,
  filter: AgentSummariesFilter,
): Promise<AgentSummary[] | null> {
  if (!client.getLastServerInfoMessage()?.features?.agentSummariesFilter) return null;
  return (await fetchAgentSummaries(client, filter)).sort(compareAgentsByCreation);
}

async function fetchAgentSummaries(
  client: AgentSummariesClient,
  filter?: AgentSummariesFilter,
): Promise<AgentSummary[]> {
  const agents: AgentSummary[] = [];
  await client.listAgentSummaries((batch) => agents.push(...batch), filter);
  return agents;
}

/**
 * Every agent, archived and background ones included, in no particular order. Pages of whole
 * snapshots take minutes over a long history, so a daemon that has summaries is asked for those.
 */
async function fetchAgentsToMatch(client: AgentNameLookupClient): Promise<AgentSummary[]> {
  if (!client.getLastServerInfoMessage()?.features?.agentSummaries) {
    return fetchAllAgents(client, { filter: { includeArchived: true, includeBackground: true } });
  }
  return fetchAgentSummaries(client);
}

function formatAmbiguousAgentIds(agents: readonly AgentSummary[]): string {
  const preview = agents
    .slice(0, 5)
    .map((entry) => entry.id.slice(0, 8))
    .join(", ");
  return agents.length > 5 ? `${preview}, …` : preview;
}

/**
 * Resolve identifiers via `fetch_agent` first so daemon ambiguity checks apply across all agents
 * (including archived, background, and unlisted records). Fall back to directory matching for
 * case-insensitive prefixes and partial titles that `fetch_agent` does not match.
 */
export async function resolveAgentEntry(
  client: AgentNameLookupClient,
  agentIdArg: string,
): Promise<AgentSummary | null> {
  const trimmed = agentIdArg.trim();
  if (!trimmed) {
    return null;
  }

  // Fast-path complete UUIDs via direct fetchAgent so we never paginate archived agents.
  // COMPAT(fullAgentIdExact): daemons before v0.16.0 resolve a full agent ID
  // that matches no agent to an agent titled with it, so archive, detach and
  // reload accept their answer only when it is that ID. Remove after 2027-05-15.
  if (FULL_AGENT_UUID_PATTERN.test(trimmed)) {
    const agentId = trimmed.toLowerCase();
    const fetchResult = await client.fetchAgent({ agentId });
    return fetchResult?.agent.id.toLowerCase() === agentId ? fetchResult.agent : null;
  }

  // The daemon matches prefixes case-sensitively and can also return an exact title.
  // Check all stored IDs before letting a mixed-case title win.
  const prefix = trimmed.toLowerCase();
  if (prefix !== trimmed && /^[a-f0-9-]+$/.test(prefix)) {
    const result = await client.fetchAgent({ agentId: prefix });
    if (result?.agent.id.toLowerCase().startsWith(prefix)) return result.agent;
  }

  const fetchResult = await client.fetchAgent({ agentId: trimmed });
  if (fetchResult) {
    return fetchResult.agent;
  }

  // The ambiguity message names the first matches, latest created first.
  const matches = matchAgents(trimmed, await fetchAgentsToMatch(client)).sort(
    compareAgentsByCreation,
  );
  if (matches.length > 1) {
    throw new Error(
      `Agent identifier "${trimmed}" is ambiguous (${formatAmbiguousAgentIds(matches)})`,
    );
  }
  return matches[0] ?? null;
}

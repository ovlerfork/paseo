import type { Command } from "commander";
import type { AgentSnapshotPayload, AgentSummary } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { fetchAllAgents } from "../../utils/agent-directory.js";
import type { CommandOptions, ListResult, OutputSchema, CommandError } from "../../output/index.js";
import { collectMultiple } from "../../utils/command-options.js";
import { isSameOrDescendantPath, shortenHomePath } from "../../utils/paths.js";
import { resolveDisplayModel } from "./display-model.js";

type FetchAgentsOptions = NonNullable<
  Parameters<Awaited<ReturnType<typeof connectToDaemon>>["fetchAgents"]>[0]
>;

export function addLsOptions(cmd: Command): Command {
  return cmd
    .description("List agents. By default excludes archived agents.")
    .option("-a, --all", "Include archived and background agents")
    .option("-g, --global", "List agents across all directories")
    .option("--background", "Include background agents and agents in background workspaces")
    .option(
      "--label <key=value>",
      "Filter by label (can be used multiple times)",
      collectMultiple,
      [],
    )
    .option("--thinking <id>", "Filter by thinking option ID");
}

/** Agent list item for structured output and table display. */
export interface AgentListItem extends Pick<
  AgentSummary,
  "createdAt" | "updatedAt" | "lastUserMessageAt" | "archivedAt" | "backgroundWork" | "waitingOn"
> {
  id: string;
  shortId: string;
  name: string;
  provider: string;
  thinking: string;
  status: string;
  cwd: string;
  created: string;
  background: boolean;
  labels: Record<string, string>;
  workspaceId: string | null;
}

/** Helper to get relative time string */
function relativeTime(date: Date | string): string {
  const now = Date.now();
  const then = new Date(date).getTime();
  const seconds = Math.floor((now - then) / 1000);

  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`;
  return `${Math.floor(seconds / 86400)} days ago`;
}

/** Schema for agent ls output */
export const agentLsSchema: OutputSchema<AgentListItem> = {
  idField: "shortId",
  columns: [
    { header: "AGENT ID", field: "shortId", width: 12 },
    { header: "NAME", field: "name", width: 20 },
    { header: "PROVIDER", field: "provider", width: 15 },
    { header: "THINKING", field: "thinking", width: 12 },
    {
      header: "STATUS",
      field: "status",
      width: 10,
      color: (value) => {
        if (value === "running") return "green";
        if (value === "idle") return "yellow";
        if (value === "error") return "red";
        return undefined;
      },
    },
    { header: "CWD", field: "cwd", width: 30 },
    { header: "CREATED", field: "created", width: 15 },
  ],
};

const agentLsInclusiveSchema: OutputSchema<AgentListItem> = {
  ...agentLsSchema,
  columns: [
    ...agentLsSchema.columns,
    { header: "BACKGROUND", field: (item) => (item.background ? "yes" : "-"), width: 10 },
    { header: "ARCHIVED", field: (item) => (item.archivedAt ? "yes" : "-"), width: 8 },
  ],
};

/** Transform an agent of the daemon's listing to AgentListItem */
function toListItem(agent: AgentSummary, home: string | undefined): AgentListItem {
  const model = resolveDisplayModel(agent);
  return {
    id: agent.id,
    shortId: agent.id.slice(0, 7),
    name: agent.title ?? "-",
    provider: model ? `${agent.provider}/${model}` : agent.provider,
    thinking: agent.effectiveThinkingOptionId ?? "auto",
    status: agent.status,
    cwd: shortenHomePath(agent.cwd, home),
    created: relativeTime(agent.createdAt),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt,
    archivedAt: agent.archivedAt,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    background: agent.background === true,
    labels: agent.labels,
    workspaceId: agent.workspaceId ?? null,
  };
}

export type AgentLsResult = ListResult<AgentListItem>;

export interface AgentLsOptions extends CommandOptions {
  /** -a: Include archived agents */
  all?: boolean;
  /** -g: List agents across all directories */
  global?: boolean;
  /** --background: Include background workspace agents */
  background?: boolean;
  /** Filter by specific status */
  status?: string;
  /** Filter by specific cwd */
  cwd?: string;
  /** Filter by labels (key=value format) */
  label?: string[];
  /** Filter by thinking option ID */
  thinking?: string;
}

function parseLabelFilters(labels: string[] | undefined): Record<string, string> {
  return Object.fromEntries(
    (labels ?? []).map((label) => {
      const separator = label.indexOf("=");
      const key = label.slice(0, separator);
      if (separator === -1 || !key.trim()) {
        throw {
          code: "INVALID_LABEL",
          message: `Invalid label format: ${label}`,
          details: "Labels must include a non-empty key in key=value format",
        } satisfies CommandError;
      }
      return [key, label.slice(separator + 1)];
    }),
  );
}

export function buildAgentLsFetchOptions(
  options: Pick<AgentLsOptions, "all" | "global" | "background" | "label" | "thinking">,
): FetchAgentsOptions {
  const labelFilters = parseLabelFilters(options.label);
  const normalizedThinkingOptionId = options.thinking?.trim();
  const daemonFilter: NonNullable<FetchAgentsOptions["filter"]> = {};

  if (options.all) {
    daemonFilter.includeArchived = true;
  }
  if (options.background || options.all) {
    daemonFilter.includeBackground = true;
  }
  if (Object.keys(labelFilters).length > 0) {
    daemonFilter.labels = labelFilters;
  }
  if (normalizedThinkingOptionId) {
    daemonFilter.thinkingOptionId = normalizedThinkingOptionId;
  }

  const fetchOptions: FetchAgentsOptions = {};
  if (!options.global && !options.all) {
    fetchOptions.scope = "active";
  }
  if (Object.keys(daemonFilter).length > 0) {
    fetchOptions.filter = daemonFilter;
  }
  return fetchOptions;
}

interface AgentLsClient {
  fetchAgents(options?: FetchAgentsOptions): Promise<{
    entries: { agent: AgentSnapshotPayload }[];
    pageInfo: { nextCursor: string | null };
  }>;
  listAgentSummaries(onAgents: (agents: AgentSummary[]) => void): Promise<void>;
  getLastServerInfoMessage(): { features?: { agentSummaries?: boolean } | null } | null;
  close(): Promise<void>;
}

/** Pages of whole snapshots are slow over a long history, so `-a` asks for summaries. */
async function fetchListedAgents(
  client: AgentLsClient,
  options: AgentLsOptions,
  fetchOptions: FetchAgentsOptions,
  onAgents: (agents: AgentSummary[]) => void,
): Promise<void> {
  const listsEveryAgent = options.all && !fetchOptions.filter?.labels && !options.thinking;
  if (listsEveryAgent && client.getLastServerInfoMessage()?.features?.agentSummaries) {
    await client.listAgentSummaries(onAgents);
  } else {
    onAgents(await fetchAllAgents(client, fetchOptions));
  }
}

interface ListingRow {
  item: AgentListItem;
  statusOrder: number;
  createdAt: number;
}

const STATUS_ORDER: Record<string, number> = { running: 0, idle: 1 };

function toListingRow(agent: AgentSummary, home: string | undefined): ListingRow {
  return {
    item: toListItem(agent, home),
    statusOrder: STATUS_ORDER[agent.status] ?? 999,
    createdAt: Date.parse(agent.createdAt),
  };
}

/** Running agents first, then idle, then others; within each group, most recent first. */
function compareListingRows(a: ListingRow, b: ListingRow): number {
  return (
    a.statusOrder - b.statusOrder || b.createdAt - a.createdAt || a.item.id.localeCompare(b.item.id)
  );
}

/**
 * Agent ls command semantics:
 * - `paseo agent ls`    → active non-archived agents
 * - `paseo agent ls -g` → global non-archived agents
 * - `paseo agent ls -a` → all agents, including archived and background
 * - `paseo agent ls -ag` → global agents, including archived
 */
export async function runLsCommand(
  options: AgentLsOptions,
  _command: Command,
): Promise<AgentLsResult> {
  return listAgents(options);
}

export async function listAgents(
  options: AgentLsOptions,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<AgentLsClient> = connectToDaemon,
): Promise<AgentLsResult> {
  const fetchOptions = buildAgentLsFetchOptions(options);
  const client = await connect({ target: options.daemonTarget });

  try {
    const normalizedThinkingOptionId = options.thinking?.trim();
    if (options.thinking !== undefined && !normalizedThinkingOptionId) {
      const error: CommandError = {
        code: "INVALID_THINKING_OPTION",
        message: "--thinking cannot be empty",
      };
      throw error;
    }

    const labelFilters = Object.entries(fetchOptions.filter?.labels ?? {});
    const isListed = (agent: AgentSummary) =>
      // By default, exclude archived agents. `-a` includes them.
      (options.all || !agent.archivedAt) &&
      (!options.status || agent.status === options.status) &&
      (!options.cwd || isSameOrDescendantPath(options.cwd, agent.cwd)) &&
      labelFilters.every(([key, value]) => agent.labels[key] === value);

    // Built while the rest is still on its way, so a long listing is almost ready with its last part.
    const rows: ListingRow[] = [];
    // Reading the environment is slow enough to show when each of many agents does it.
    const home = process.env.HOME;
    await fetchListedAgents(client, options, fetchOptions, (agents) => {
      for (const agent of agents) if (isListed(agent)) rows.push(toListingRow(agent, home));
    });

    await client.close();

    const items = rows.sort(compareListingRows).map((row) => row.item);

    return {
      type: "list",
      data: items,
      schema: options.all || options.background ? agentLsInclusiveSchema : agentLsSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "LIST_AGENTS_FAILED",
      message: `Failed to list agents: ${message}`,
    };
    throw error;
  }
}

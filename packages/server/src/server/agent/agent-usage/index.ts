import path from "node:path";
import type { Logger } from "pino";
import type { DaemonDatabase } from "../../database/index.js";
import type { AgentUsageAmounts } from "../../messages.js";
import type { SpentUsage, UsageSpentEvent } from "../agent-sdk-types.js";
import type { MeasuredTokens } from "../providers/turn-metrics.js";
import {
  CodexRolloutIndex,
  readCodexRequests,
  type CodexRequest,
  type CodexRollout,
} from "./internal/codex-rollouts.js";
import {
  OpenAiPriceList,
  priceOpenAiRequest,
  type OpenAiPrices,
} from "./internal/openai-prices.js";
import {
  AgentUsageTable,
  type AgentTreeUsage,
  type UnreadRollout,
} from "./internal/usage-table.js";

export { codexTokens } from "./internal/codex-rollouts.js";
export { agentUsageSchema } from "./internal/schema.js";
export type { AgentTreeUsage } from "./internal/usage-table.js";

/** An agent's sums with a provider that has none of its own to show. */
export interface CodexUsage {
  totals: AgentUsageAmounts;
  lastReply: MeasuredTokens | null;
}

export type CodexUsageListener = (agentId: string, usage: CodexUsage) => void;

export interface AgentUsageLedgerOptions {
  /** Opened with `agentUsageSchema`. The caller closes it. */
  database: DaemonDatabase;
  paseoHome: string;
  codexHome: string;
  logger: Logger;
  fetchPriceCatalog?: () => Promise<unknown>;
}

/** What every stored agent used, per provider and model, and the sums over the agents below one. */
export class AgentUsageLedger {
  private readonly table: AgentUsageTable;
  private readonly prices: OpenAiPriceList;
  private readonly codexHome: string;
  private readonly logger: Logger;
  private readonly unread = new Map<string, UnreadRollout>();
  private reading: Promise<void> | null = null;
  private codexListener: CodexUsageListener = () => {};

  constructor(options: AgentUsageLedgerOptions) {
    this.logger = options.logger.child({ module: "agent", component: "agent-usage" });
    this.table = new AgentUsageTable(options.database);
    this.prices = new OpenAiPriceList(
      path.join(options.paseoHome, "openai-prices.json"),
      this.logger,
      options.fetchPriceCatalog,
    );
    this.codexHome = options.codexHome;
  }

  /** Called with a Codex agent's sums each time they grow. */
  onCodexUsage(listener: CodexUsageListener): void {
    this.codexListener = listener;
  }

  async record(agentId: string, { provider, spent, openAi }: UsageSpentEvent): Promise<void> {
    if (!openAi) {
      this.table.add(agentId, provider, spent);
      return;
    }
    const prices = await this.prices.get();
    const { serviceTier, lastReply } = openAi;
    this.table.add(
      agentId,
      provider,
      spent.map((request) => ({
        ...request,
        costUsd: priceOpenAiRequest(prices, { ...request, serviceTier }),
      })),
    );
    this.codexListener(agentId, { totals: this.table.readAgent(agentId, provider), lastReply });
    const unread = this.table.readUnread(agentId);
    if (unread) this.readRollouts([unread]);
  }

  /**
   * Null for an unknown agent. Codex agents from before usage was recorded count without usage
   * until their rollouts are read, which this starts and does not wait for.
   */
  readTree(agentId: string): AgentTreeUsage | null {
    const tree = this.table.readTree(agentId);
    if (!tree) return null;
    this.readRollouts(tree.unread);
    return tree.usage;
  }

  /** Resolves once no rollout is being read. */
  async settled(): Promise<void> {
    await this.reading;
  }

  private readRollouts(unread: readonly UnreadRollout[]): void {
    for (const rollout of unread) this.unread.set(rollout.agentId, rollout);
    if (this.unread.size === 0) return;
    this.reading ??= this.drainUnread()
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "Could not read what earlier Codex agents used");
      })
      .finally(() => {
        this.unread.clear();
        this.reading = null;
      });
  }

  private async drainUnread(): Promise<void> {
    const prices = await this.prices.get();
    // Reading them now would store them without a cost for good.
    if (!prices) return;
    let index: { since: number; rollouts: CodexRolloutIndex } | null = null;
    for (const [agentId, unread] of this.unread) {
      const since = Date.parse(unread.since);
      if (!index || since < index.since) {
        const earliest = Math.min(
          ...Array.from(this.unread.values(), (other) => Date.parse(other.since)),
        );
        index = {
          since: earliest,
          rollouts: await CodexRolloutIndex.read(this.codexHome, new Date(earliest)),
        };
      }
      const rollouts = await index.rollouts.rolloutsOf(unread.threadId, unread.until);
      await this.readRollout(unread, rollouts, prices);
      this.unread.delete(agentId);
    }
  }

  private async readRollout(
    unread: UnreadRollout,
    rollouts: readonly CodexRollout[],
    prices: OpenAiPrices,
  ): Promise<void> {
    const byModel = new Map<string | null, SpentUsage>();
    let lastReply: MeasuredTokens | null = null;
    const count = (request: CodexRequest) => {
      const costUsd = priceOpenAiRequest(prices, request);
      const spent = byModel.get(request.model);
      byModel.set(request.model, {
        model: request.model,
        tokens: spent ? addTokens(spent.tokens, request.tokens) : request.tokens,
        costUsd: costUsd === null ? (spent?.costUsd ?? null) : (spent?.costUsd ?? 0) + costUsd,
      });
    };
    for (const [position, { file, until }] of rollouts.entries()) {
      try {
        for await (const request of readCodexRequests(file, { since: unread.since, until })) {
          count(request);
          // The first is the agent's current thread.
          if (position === 0) lastReply = request.tokens;
        }
      } catch (error) {
        this.logger.warn({ err: error, file }, "Could not read a Codex rollout to its end");
      }
    }
    this.table.addRollout(unread.agentId, [...byModel.values()]);
    if (byModel.size === 0) return;
    this.codexListener(unread.agentId, {
      totals: this.table.readAgent(unread.agentId, "codex"),
      lastReply,
    });
  }
}

function addTokens(a: MeasuredTokens, b: MeasuredTokens): MeasuredTokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

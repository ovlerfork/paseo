import { z } from "zod";
import { codexTokens } from "../../agent-usage/index.js";
import type { SpentUsage } from "../../agent-sdk-types.js";

const breakdownSchema = z.object({
  inputTokens: z.number(),
  cachedInputTokens: z.number().default(0),
  cacheWriteInputTokens: z.number().default(0),
  outputTokens: z.number(),
});
const turnStartedSchema = z.object({ threadId: z.string(), turn: z.object({ id: z.string() }) });
const threadStartedSchema = z.object({
  thread: z.object({ id: z.string(), model: z.string().nullish() }),
});
const settingsUpdatedSchema = z.object({
  threadId: z.string(),
  threadSettings: z.object({ model: z.string() }),
});
const tokenUsageSchema = z.object({
  threadId: z.string(),
  turnId: z.string(),
  tokenUsage: z.object({ total: breakdownSchema, last: breakdownSchema }),
});

export interface CodexSpentRequest extends SpentUsage {
  threadId: string;
}

/** Counts the model requests of a thread and its subagents from Codex's notifications. */
export class CodexUsageMeter {
  private readonly models = new Map<string, string>();
  private readonly turns = new Map<string, string>();
  private readonly counted = new Map<string, string>();

  /** The request a notification reports, if it reports one that was not counted yet. */
  observe(method: string, params: unknown): CodexSpentRequest | null {
    switch (method) {
      case "thread/started": {
        const thread = threadStartedSchema.safeParse(params).data?.thread;
        if (thread?.model) this.models.set(thread.id, thread.model);
        return null;
      }
      case "thread/settings/updated": {
        const update = settingsUpdatedSchema.safeParse(params).data;
        if (update) this.models.set(update.threadId, update.threadSettings.model);
        return null;
      }
      case "turn/started": {
        const started = turnStartedSchema.safeParse(params).data;
        if (started) this.turns.set(started.threadId, started.turn.id);
        return null;
      }
      case "thread/tokenUsage/updated":
        return this.request(params);
      default:
        return null;
    }
  }

  private request(params: unknown): CodexSpentRequest | null {
    const usage = tokenUsageSchema.safeParse(params).data;
    if (!usage) return null;
    const { threadId, turnId, tokenUsage } = usage;
    // Codex repeats the last count of an earlier turn when it resumes or forks a thread, and the
    // last count of this one when nothing was requested since.
    if (this.turns.get(threadId) !== turnId) return null;
    const total = JSON.stringify(tokenUsage.total);
    if (this.counted.get(threadId) === total) return null;
    this.counted.set(threadId, total);
    const { last } = tokenUsage;
    return {
      threadId,
      model: this.models.get(threadId) ?? null,
      tokens: codexTokens({
        input: last.inputTokens,
        cacheRead: last.cachedInputTokens,
        cacheWrite: last.cacheWriteInputTokens,
        output: last.outputTokens,
      }),
      costUsd: null,
    };
  }
}

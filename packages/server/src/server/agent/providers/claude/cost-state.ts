import { open } from "node:fs/promises";
import { z } from "zod";
import type { SpentUsage } from "../../agent-sdk-types.js";

/** Running totals per model, as Claude Code names it. */
export type ClaudeModelTotals = ReadonlyMap<string, SpentUsage>;

const CHUNK_BYTES = 1024 * 1024;
const COST_STATE = Buffer.from('{"type":"cost-state"');

const modelUsageSchema = z.record(
  z.string(),
  z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadInputTokens: z.number().default(0),
    cacheCreationInputTokens: z.number().default(0),
    costUSD: z.number().nullish(),
  }),
);
const costStateSchema = z.object({ modelUsage: modelUsageSchema });

/** Null when the totals do not have the shape this reads. */
export function readClaudeModelUsage(modelUsage: unknown): ClaudeModelTotals | null {
  const parsed = modelUsageSchema.safeParse(modelUsage).data;
  if (!parsed) return null;
  return new Map(
    Object.entries(parsed).map(([model, usage]) => [
      model,
      {
        model,
        tokens: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          cacheRead: usage.cacheReadInputTokens,
          cacheWrite: usage.cacheCreationInputTokens,
        },
        costUsd: usage.costUSD ?? null,
      },
    ]),
  );
}

/**
 * The totals Claude Code goes on counting from when it resumes this transcript. It writes them
 * there each time it exits, and not when it is killed. Empty when there are none.
 */
export async function readClaudeRestoredTotals(transcriptPath: string): Promise<ClaudeModelTotals> {
  const line = await findLastCostState(transcriptPath);
  if (line === null) return new Map();
  return readClaudeModelUsage(costStateSchema.parse(JSON.parse(line)).modelUsage) ?? new Map();
}

/** Reads from the end, where an exit left it. */
async function findLastCostState(transcriptPath: string): Promise<string | null> {
  const file = await open(transcriptPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    const { size } = await file.stat();
    for (let end = size; end > 0; ) {
      const start = Math.max(0, end - CHUNK_BYTES);
      // Reads a little of the next chunk again, for a line that starts across the border.
      const length = Math.min(size, end + COST_STATE.length) - start;
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, start);
      const found = buffer.lastIndexOf(COST_STATE);
      if (found !== -1) return await readLine(file, start + found, size);
      end = start;
    }
    return null;
  } finally {
    await file.close();
  }
}

async function readLine(
  file: Awaited<ReturnType<typeof open>>,
  start: number,
  size: number,
): Promise<string> {
  const length = Math.min(CHUNK_BYTES, size - start);
  const { buffer } = await file.read(Buffer.alloc(length), 0, length, start);
  const end = buffer.indexOf(10);
  return buffer.toString("utf8", 0, end === -1 ? length : end);
}

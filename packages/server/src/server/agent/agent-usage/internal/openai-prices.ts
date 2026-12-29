import { readFile } from "node:fs/promises";
import type { Logger } from "pino";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../../atomic-file.js";
import type { MeasuredTokens } from "../../providers/turn-metrics.js";

const PRICES_URL = "https://models.dev/api.json";
const ASK_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;
/** An open popover needs prices every few seconds, and the catalog is several megabytes. */
const RETRY_AFTER_MS = 60 * 1000;
const ASK_TIMEOUT_MS = 30_000;

/** Dollars per million tokens. */
const RatesSchema = z.object({
  input: z.number(),
  output: z.number(),
  cache_read: z.number().optional(),
  cache_write: z.number().optional(),
});
const ModelSchema = z.object({
  cost: RatesSchema.extend({
    /** Rates for a whole request whose prompt is longer than `size`. */
    tiers: z
      .array(RatesSchema.extend({ tier: z.object({ type: z.string(), size: z.number() }) }))
      .optional(),
  }).optional(),
  experimental: z
    .object({
      modes: z
        .record(
          z.string(),
          z.object({
            cost: RatesSchema.optional(),
            provider: z
              .object({ body: z.object({ service_tier: z.string().optional() }).optional() })
              .optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});
const ModelsSchema = z.record(z.string(), ModelSchema);
const StoredPricesSchema = z.object({ receivedAt: z.number(), models: ModelsSchema.nullable() });
const CatalogSchema = z.object({
  openai: z.object({ models: z.record(z.string(), z.unknown()) }),
});

type Rates = z.infer<typeof RatesSchema>;
type StoredPrices = z.infer<typeof StoredPricesSchema>;
export type OpenAiPrices = z.infer<typeof ModelsSchema>;

/** What one request cost, or null for a model without a price. */
export function priceOpenAiRequest(
  prices: OpenAiPrices | null,
  request: { model: string | null; tokens: MeasuredTokens; serviceTier: string | null },
): number | null {
  const model = request.model === null ? undefined : prices?.[request.model];
  if (!model?.cost) return null;
  const { input, output, cacheRead, cacheWrite } = request.tokens;
  const rates = pickRates(model, input + cacheRead + cacheWrite, request.serviceTier);
  return (
    (input * rates.input +
      cacheRead * (rates.cache_read ?? rates.input) +
      cacheWrite * (rates.cache_write ?? rates.input) +
      output * rates.output) /
    1_000_000
  );
}

function pickRates(
  model: z.infer<typeof ModelSchema>,
  promptTokens: number,
  serviceTier: string | null,
): Rates {
  const mode = Object.entries(model.experimental?.modes ?? {}).find(
    ([name, { provider }]) =>
      serviceTier !== null &&
      (name === serviceTier || provider?.body?.service_tier === serviceTier),
  );
  if (mode?.[1].cost) return mode[1].cost;
  const longPrompt = (model.cost!.tiers ?? [])
    .filter(({ tier }) => tier.type === "context" && promptTokens > tier.size)
    .sort((a, b) => b.tier.size - a.tier.size)[0];
  return longPrompt ?? model.cost!;
}

/**
 * OpenAI's list prices from models.dev, kept in `file`. They are asked for when a price is needed
 * and the ones there are a day old. The request says nothing about the host or the user.
 */
export class OpenAiPriceList {
  private stored: Promise<StoredPrices> | null = null;
  private asking: Promise<void> | null = null;
  private failedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly file: string,
    private readonly logger: Logger,
    private readonly fetchCatalog: () => Promise<unknown> = fetchModelsDev,
    private readonly now: () => number = Date.now,
  ) {}

  /** Null when they were never received. Waits for the network only then. */
  async get(): Promise<OpenAiPrices | null> {
    const { receivedAt, models } = await this.load();
    const now = this.now();
    if (now - receivedAt >= ASK_AGAIN_AFTER_MS && now - this.failedAt >= RETRY_AFTER_MS) {
      this.asking ??= this.ask().finally(() => {
        this.asking = null;
      });
    }
    if (models === null) await this.asking;
    return (await this.load()).models;
  }

  private load(): Promise<StoredPrices> {
    this.stored ??= readFile(this.file, "utf8").then(
      (text) => StoredPricesSchema.catch({ receivedAt: 0, models: null }).parse(parseJson(text)),
      () => ({ receivedAt: 0, models: null }),
    );
    return this.stored;
  }

  private async ask(): Promise<void> {
    let models: OpenAiPrices;
    try {
      models = readModels(await this.fetchCatalog());
    } catch (error) {
      this.logger.warn({ err: error }, "Could not get OpenAI's prices");
      this.failedAt = this.now();
      return;
    }
    const stored = { receivedAt: this.now(), models };
    this.stored = Promise.resolve(stored);
    await writeJsonFileAtomic(this.file, stored).catch((error: unknown) => {
      this.logger.warn({ err: error }, "Could not keep OpenAI's prices");
    });
  }
}

/** Leaves out a model whose prices do not have the shape this reads. */
function readModels(catalog: unknown): OpenAiPrices {
  const models = Object.entries(CatalogSchema.parse(catalog).openai.models).flatMap(
    ([id, value]) => {
      const model = ModelSchema.safeParse(value).data;
      return model ? [[id, model] as const] : [];
    },
  );
  if (models.length === 0) throw new Error("models.dev has no OpenAI prices this can read");
  return Object.fromEntries(models);
}

async function fetchModelsDev(): Promise<unknown> {
  const response = await fetch(PRICES_URL, { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`models.dev answered ${response.status}`);
  return response.json();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

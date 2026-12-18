/** USD per million tokens. */
type Rates = {
  audioOutputUsdPerMillion?: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** For input tokens read from the provider's prompt cache; the input rate when absent. */
  cachedInputUsdPerMillion?: number;
};

/**
 * What one model costs at its list price. Spend-guard budgets and evaluation reports both price
 * calls from this table; a budget errs high through the usage it assumes, not through its rates.
 */
export type ModelPrice = Rates & {
  provider: string;
  /** The rates for every token of a call whose input is longer than `inputTokensAbove`. */
  longInput?: Rates & { inputTokensAbove: number };
  /** The most output one call can bill, reasoning included; `DEFAULT_MAX_OUTPUT_TOKENS` if absent. */
  maxOutputTokens?: number;
  /** Where the price comes from and when it was read. */
  source: string;
  /** A list price standing in for quota-based billing, or a price nobody has confirmed. */
  uncertain?: boolean;
};

/** Workers AI bills neurons: $0.011 per 1,000 (developers.cloudflare.com/workers-ai/platform/pricing, 2026-10). */
const WORKERS_AI_USD_PER_THOUSAND_NEURONS = 0.011;

/** USD per million tokens for a Workers AI rate in neurons per 1,000 tokens. */
function neuronsPerThousandTokens(neurons: number) {
  return neurons * WORKERS_AI_USD_PER_THOUSAND_NEURONS;
}

/** Keys are model ids without a provider prefix (see `normalizeModel`). */
const MODEL_PRICES = {
  "gemini-live-1": {
    provider: "google",
    inputUsdPerMillion: 0.75,
    cachedInputUsdPerMillion: 0.0375,
    outputUsdPerMillion: 4.5,
    audioOutputUsdPerMillion: 12,
    source: "https://aistudio.google.com/docs/pricing#gemini-live-1 (2026-12-18)",
  },
  "@cf/cloudflare/clef": {
    provider: "workers-ai",
    // Observed on the owner's bill for 2026-10-14: 2.04M neurons for 93.3M input tokens, about
    // 21.8 neurons per 1,000 input tokens ($0.24 per million, as Pi 1.2.0's registry lists it).
    // Clef's answers are not billed as output.
    inputUsdPerMillion: neuronsPerThousandTokens(21.8),
    outputUsdPerMillion: 0,
    source: "owner's Workers AI bill, 2026-10-14",
  },
  "@cf/cloudflare/clef-flash": {
    provider: "workers-ai",
    inputUsdPerMillion: 0.09,
    outputUsdPerMillion: 0,
    source: "Pi 1.2.0 model registry (cloudflare-workers-ai), read 2026-10-15",
    uncertain: true,
  },
  jev: {
    provider: "typesafe",
    // Output is free.
    inputUsdPerMillion: 0.042,
    outputUsdPerMillion: 0,
    source: "TypeSafe pricing, 2026-10",
  },
  "glm-5.3-flash": {
    provider: "opencode",
    inputUsdPerMillion: 0.15,
    outputUsdPerMillion: 0.5,
    cachedInputUsdPerMillion: 0.03,
    maxOutputTokens: 131_072,
    // OpenCode Go bills a monthly allowance at these list rates; a reply's usage.opencode.list_cost
    // matched them to the token on 2026-11-21.
    source: "OpenCode Go /zen/go/v1/models, read 2026-11-21",
  },
  "deepseek-v4.1-flash": {
    provider: "opencode",
    inputUsdPerMillion: 0.15,
    outputUsdPerMillion: 0.6,
    cachedInputUsdPerMillion: 0.003,
    maxOutputTokens: 384_000,
    source: "Pi 1.3.0 model registry (opencode, opencode-go), read 2026-10-19",
    uncertain: true,
  },
  "gemini-3.8-flash": {
    provider: "google",
    // Thinking tokens bill as output.
    inputUsdPerMillion: 0.75,
    outputUsdPerMillion: 3.75,
    cachedInputUsdPerMillion: 0.075,
    maxOutputTokens: 65_536,
    source: "Pi 1.3.0 model registry (google), read 2026-10-30",
  },
  "gemini-3.7-flash": {
    provider: "google",
    inputUsdPerMillion: 0.75,
    outputUsdPerMillion: 3.75,
    cachedInputUsdPerMillion: 0.075,
    maxOutputTokens: 65_536,
    source: "Pi 1.3.0 model registry (google), read 2026-10-30",
  },
  "gemini-3.5-flash": {
    provider: "google",
    inputUsdPerMillion: 1.5,
    outputUsdPerMillion: 9,
    cachedInputUsdPerMillion: 0.15,
    maxOutputTokens: 65_536,
    source: "Pi 1.3.0 model registry (google), read 2026-10-30",
  },
  "gemini-3.1-flash-lite": {
    provider: "google",
    inputUsdPerMillion: 0.25,
    outputUsdPerMillion: 1.5,
    cachedInputUsdPerMillion: 0.025,
    maxOutputTokens: 65_536,
    source: "Pi 1.3.0 model registry (google), read 2026-10-30",
  },
  // A 1024px square from the Flash image models is 1,290 image output tokens.
  "gemini-3.1-flash-image": {
    provider: "google",
    inputUsdPerMillion: 0.5,
    outputUsdPerMillion: 60,
    // Google's output limit for its Flash Image models.
    maxOutputTokens: 32_768,
    source: "Google Gemini API pricing (image output), read 2026-10-22",
  },
  "gemini-3.1-pro-preview": {
    provider: "google",
    inputUsdPerMillion: 2,
    outputUsdPerMillion: 12,
    cachedInputUsdPerMillion: 0.2,
    longInput: {
      inputTokensAbove: 200_000,
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 18,
      cachedInputUsdPerMillion: 0.4,
    },
    maxOutputTokens: 65_536,
    source: "Pi 1.3.0 model registry (google), read 2026-10-30",
  },
  "gemini-2.5-computer-use-preview-10-2025": {
    provider: "google",
    inputUsdPerMillion: 1.25,
    outputUsdPerMillion: 10,
    longInput: { inputTokensAbove: 200_000, inputUsdPerMillion: 2.5, outputUsdPerMillion: 15 },
    maxOutputTokens: 64_000,
    source: "Pi 1.3.0 model registry (google), read 2026-10-30",
  },
  "gpt-6.2-sol": {
    provider: "openai",
    // Codex runs bill the owner's ChatGPT plan, not per token; the API list price stands in.
    inputUsdPerMillion: 2,
    outputUsdPerMillion: 10,
    cachedInputUsdPerMillion: 0.1,
    longInput: {
      inputTokensAbove: 272_000,
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.2,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.6.0 model registry (openai, openai-codex), read 2026-12-09",
    uncertain: true,
  },
  "gpt-6.1-sol": {
    provider: "openai",
    // Codex runs bill the owner's ChatGPT plan, not per token; the API list price stands in.
    inputUsdPerMillion: 2,
    outputUsdPerMillion: 10,
    cachedInputUsdPerMillion: 0.1,
    longInput: {
      inputTokensAbove: 272_000,
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.2,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (openai, openai-codex), read 2026-10-30",
    uncertain: true,
  },
  "gpt-6-sol": {
    provider: "openai",
    inputUsdPerMillion: 2,
    outputUsdPerMillion: 10,
    cachedInputUsdPerMillion: 0.2,
    longInput: {
      inputTokensAbove: 272_000,
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.4,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (openai, openai-codex), read 2026-10-30",
    uncertain: true,
  },
  "gpt-6.1-terra": {
    provider: "openai",
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 5,
    cachedInputUsdPerMillion: 0.05,
    longInput: {
      inputTokensAbove: 272_000,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 7.5,
      cachedInputUsdPerMillion: 0.1,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.6.0 model registry (openai, openai-codex), read 2026-12-07",
    uncertain: true,
  },
  "gpt-6-luna": {
    provider: "openai",
    inputUsdPerMillion: 0.1,
    outputUsdPerMillion: 0.5,
    cachedInputUsdPerMillion: 0.01,
    longInput: {
      inputTokensAbove: 272_000,
      inputUsdPerMillion: 0.2,
      outputUsdPerMillion: 0.75,
      cachedInputUsdPerMillion: 0.02,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (openai, openai-codex), read 2026-10-30",
    uncertain: true,
  },
  "gpt-6-astra": {
    provider: "openai",
    inputUsdPerMillion: 10,
    outputUsdPerMillion: 50,
    cachedInputUsdPerMillion: 1,
    longInput: {
      inputTokensAbove: 272_000,
      inputUsdPerMillion: 20,
      outputUsdPerMillion: 75,
      cachedInputUsdPerMillion: 2,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (openai, openai-codex), read 2026-10-30",
    uncertain: true,
  },
  // Image models bill text input and image output tokens; a low 1024x1024 square is 272 output
  // tokens and a medium one 1056, so an estimate in tokens follows the quality asked for.
  "gpt-image-1-mini": {
    provider: "openai",
    inputUsdPerMillion: 2.5,
    outputUsdPerMillion: 8,
    source: "OpenAI pricing (image input as the upper input tier), read 2026-10-21",
  },
  "gpt-image-2.5-flare": {
    provider: "openai",
    inputUsdPerMillion: 8,
    outputUsdPerMillion: 30,
    source: "OpenAI pricing (image input as the upper input tier), read 2026-10-25",
  },
  "gpt-image-2.5-sunburst": {
    provider: "openai",
    inputUsdPerMillion: 8,
    outputUsdPerMillion: 30,
    source: "OpenAI pricing (image input as the upper input tier), read 2026-10-25",
  },
  "gpt-image-2": {
    provider: "openai",
    inputUsdPerMillion: 8,
    outputUsdPerMillion: 30,
    source: "OpenAI pricing (image input as the upper input tier), read 2026-10-25",
  },
  "gpt-image-1.5": {
    provider: "openai",
    inputUsdPerMillion: 8,
    outputUsdPerMillion: 32,
    source: "OpenAI pricing (image input as the upper input tier), read 2026-10-25",
  },
  "claude-haiku-5-5": {
    provider: "anthropic",
    inputUsdPerMillion: 0.1,
    outputUsdPerMillion: 0.5,
    cachedInputUsdPerMillion: 0.01,
    longInput: {
      inputTokensAbove: 100_000,
      inputUsdPerMillion: 0.5,
      outputUsdPerMillion: 2.5,
      cachedInputUsdPerMillion: 0.05,
    },
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (anthropic), read 2026-10-30",
  },
  "claude-sonnet-5-5": {
    provider: "anthropic",
    inputUsdPerMillion: 2,
    outputUsdPerMillion: 10,
    cachedInputUsdPerMillion: 0.1,
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (anthropic), read 2026-10-30",
  },
  "claude-opus-5-5": {
    provider: "anthropic",
    inputUsdPerMillion: 4,
    outputUsdPerMillion: 20,
    cachedInputUsdPerMillion: 0.2,
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (anthropic), read 2026-10-30",
  },
  "claude-fable-5-1": {
    provider: "anthropic",
    inputUsdPerMillion: 10,
    outputUsdPerMillion: 50,
    cachedInputUsdPerMillion: 0.25,
    maxOutputTokens: 128_000,
    source: "Pi 1.3.0 model registry (anthropic), read 2026-10-30",
  },
} satisfies Record<string, ModelPrice>;

const prices: ReadonlyMap<string, ModelPrice> = new Map(Object.entries(MODEL_PRICES));

/** The output limit of most models above, for a model without one. */
const DEFAULT_MAX_OUTPUT_TOKENS = 128_000;

/** The most output tokens one call to `model` can bill. */
export function maxOutputTokensOf(model: string): number {
  return priceOf(model)?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * What a capped run meters a model it has no price for at: the most expensive model above, so an
 * unknown model reaches the cap early rather than late.
 */
export const UNKNOWN_MODEL_PRICE: ModelPrice = {
  provider: "unknown",
  inputUsdPerMillion: 20,
  outputUsdPerMillion: 75,
  source: "price unknown; metered at the highest price in the table",
  uncertain: true,
};

/** A model id without provider prefixes such as `google/`, `openai-codex/` or `models/`. */
function normalizeModel(model: string): string {
  const id = model.trim().toLowerCase();
  if (id.startsWith("@cf/")) return id;
  return id.split("/").at(-1) ?? id;
}

/**
 * What a service tier multiplies the list price by. OpenAI's priority processing, which Codex's
 * fast mode asks for with `service_tier: "priority"`, bills twice (Pi 1.6.0's `openai-responses`
 * pricing, read 2026-12-09). No source prices gpt-6.2-sol's `ultrafast` tier; it is metered at
 * four times, above priority, so the cap errs early.
 */
export const SERVICE_TIERS = { priority: 2, ultrafast: 4 } as const;
export type ServiceTier = keyof typeof SERVICE_TIERS;

const isTier = (tier: string | null | undefined): tier is ServiceTier =>
  tier !== null && tier !== undefined && Object.hasOwn(SERVICE_TIERS, tier);

/** The id a call is metered under: the model's, marked with the paid service tier it asked for. */
export function meteredModel(model: string, serviceTier: string | null | undefined) {
  return isTier(serviceTier) ? `${model}@${serviceTier}` : model;
}

function scaled(rates: Rates, by: number): Rates {
  return {
    inputUsdPerMillion: rates.inputUsdPerMillion * by,
    outputUsdPerMillion: rates.outputUsdPerMillion * by,
    ...(rates.audioOutputUsdPerMillion === undefined
      ? {}
      : { audioOutputUsdPerMillion: rates.audioOutputUsdPerMillion * by }),
    ...(rates.cachedInputUsdPerMillion === undefined
      ? {}
      : { cachedInputUsdPerMillion: rates.cachedInputUsdPerMillion * by }),
  };
}

/**
 * The table's price for a model: an exact id, else the longest id the model starts with. A model
 * marked by `meteredModel` with a service tier costs its list price times the tier's multiplier.
 */
export function priceOf(model: string): ModelPrice | undefined {
  const at = model.lastIndexOf("@");
  const tier = at > 0 ? model.slice(at + 1) : undefined;
  if (isTier(tier)) {
    const listed = priceOf(model.slice(0, at));
    const by = SERVICE_TIERS[tier];
    return (
      listed && {
        ...listed,
        ...scaled(listed, by),
        ...(listed.longInput
          ? {
              longInput: {
                ...scaled(listed.longInput, by),
                inputTokensAbove: listed.longInput.inputTokensAbove,
              },
            }
          : {}),
        source: `${listed.source}, at the ${tier} tier's ${by}x`,
        ...(tier === "ultrafast" ? { uncertain: true } : {}),
      }
    );
  }
  const id = normalizeModel(model);
  const exact = prices.get(id);
  if (exact) return exact;
  const prefix = [...prices.keys()]
    .filter((key) => id.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  return prefix ? prices.get(prefix) : undefined;
}

export type TokenUsage = {
  audioOutputTokens?: number;
  inputTokens: number;
  outputTokens: number;
  /** How many of `inputTokens` were read from the provider's prompt cache. */
  cachedInputTokens?: number;
};

/** The rates a call with `inputTokens` of input pays. */
export function ratesFor(price: ModelPrice, inputTokens: number): Rates {
  return price.longInput && inputTokens > price.longInput.inputTokensAbove
    ? price.longInput
    : price;
}

export function costOf(price: ModelPrice, usage: TokenUsage): number {
  const rates = ratesFor(price, usage.inputTokens);
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  return (
    ((usage.inputTokens - cached) * rates.inputUsdPerMillion +
      cached * (rates.cachedInputUsdPerMillion ?? rates.inputUsdPerMillion) +
      usage.outputTokens * rates.outputUsdPerMillion +
      (usage.audioOutputTokens ?? 0) *
        ((rates.audioOutputUsdPerMillion ?? rates.outputUsdPerMillion) -
          rates.outputUsdPerMillion)) /
    1_000_000
  );
}

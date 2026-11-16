import { z } from "zod";
import type { TokenUsage } from "./prices";

/** A request to a known paid host, with the model it names. */
type PaidRequest = { provider: string; model: string };

const jsonBody = z.record(z.string(), z.json());
const modelField = z.object({ model: z.string() });

function bodyModel(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = modelField.safeParse(jsonBody.parse(JSON.parse(body)));
    return parsed.success ? parsed.data.model : undefined;
  } catch {
    return undefined;
  }
}

const outputLimitFields = z.object({
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  max_output_tokens: z.number().optional(),
  maxOutputTokens: z.number().optional(),
  generationConfig: z.object({ maxOutputTokens: z.number().optional() }).optional(),
});

/**
 * The output limit a JSON request asks for (Anthropic's and chat completions' `max_tokens`, the
 * Responses API's `max_output_tokens`, Gemini's `generationConfig.maxOutputTokens`), or undefined
 * when it sets none. Each provider counts reasoning tokens against it.
 */
export function outputLimitOf(body: string | undefined): number | undefined {
  if (!body) return undefined;
  try {
    const fields = outputLimitFields.safeParse(JSON.parse(body));
    if (!fields.success) return undefined;
    const limits = [
      fields.data.max_tokens,
      fields.data.max_completion_tokens,
      fields.data.max_output_tokens,
      fields.data.maxOutputTokens,
      fields.data.generationConfig?.maxOutputTokens,
    ].filter((limit) => limit !== undefined);
    return limits.length ? Math.max(...limits) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which paid provider and model a request reaches, or undefined for anything else. Only POSTs
 * are billed; listing models and the like is free.
 */
export function classifyPaidRequest(
  url: URL,
  method: string,
  headers: Headers,
  body: string | undefined,
): PaidRequest | undefined {
  if (method.toUpperCase() !== "POST") return undefined;
  const host = url.hostname;
  const path = url.pathname;
  if (host === "api.cloudflare.com") {
    const run = /^\/client\/v4\/accounts\/[^/]+\/ai\/run\/(.+)$/u.exec(path);
    if (run) return { provider: "workers-ai", model: decodeURIComponent(run[1]!) };
    if (/^\/client\/v4\/accounts\/[^/]+\/ai\/v1\//u.test(path))
      return { provider: "workers-ai", model: bodyModel(body) ?? "workers-ai (model not named)" };
    return undefined;
  }
  if (host === "gateway.ai.cloudflare.com") {
    const workersAI = /\/workers-ai\/(?:run\/)?(@cf\/.+)$/u.exec(path);
    return {
      provider: "cloudflare-ai-gateway",
      model: workersAI ? decodeURIComponent(workersAI[1]!) : (bodyModel(body) ?? path),
    };
  }
  if (host === "api.typesafe.ai") return { provider: "typesafe", model: bodyModel(body) ?? "jev" };
  if (host === "generativelanguage.googleapis.com" || host.endsWith("aiplatform.googleapis.com")) {
    const model = /\/models\/([^/:]+):/u.exec(path);
    return { provider: "google", model: model ? model[1]! : (bodyModel(body) ?? path) };
  }
  if (host === "api.openai.com")
    return { provider: "openai", model: bodyModel(body) ?? "openai (model not named)" };
  if (host === "chatgpt.com" && path.startsWith("/backend-api/codex"))
    return { provider: "openai-codex", model: bodyModel(body) ?? "codex (model not named)" };
  if (host === "api.anthropic.com")
    return { provider: "anthropic", model: bodyModel(body) ?? "anthropic (model not named)" };
  if (host === "ai-gateway.vercel.sh")
    return {
      provider: "vercel-ai-gateway",
      model: headers.get("ai-language-model-id") ?? bodyModel(body) ?? "gateway (model not named)",
    };
  if (host === "openrouter.ai")
    return { provider: "openrouter", model: bodyModel(body) ?? "openrouter (model not named)" };
  if (host === "opencode.ai" && path.startsWith("/inference/"))
    return { provider: "opencode", model: bodyModel(body) ?? "opencode (model not named)" };
  return undefined;
}

/** Cached input as OpenAI reports it: part of the input count, in a details object. */
const cachedDetails = z.object({ cached_tokens: z.number().optional() }).optional();

const reportedUsage = z.union([
  // Anthropic's stream reports input and output tokens in separate events. Its input count leaves
  // out what was read from or written to the cache; OpenAI's Responses usage counts cached input
  // in `input_tokens` and names it in `input_tokens_details`.
  z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
      input_tokens_details: cachedDetails,
    })
    .refine((usage) => usage.input_tokens !== undefined || usage.output_tokens !== undefined)
    .transform((usage) => {
      const read = usage.cache_read_input_tokens ?? 0;
      return {
        inputTokens: (usage.input_tokens ?? 0) + read + (usage.cache_creation_input_tokens ?? 0),
        outputTokens: usage.output_tokens ?? 0,
        cachedInputTokens: read + (usage.input_tokens_details?.cached_tokens ?? 0),
      };
    }),
  z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number().optional(),
      prompt_tokens_details: cachedDetails,
    })
    .transform((usage) => ({
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens ?? 0,
      cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    })),
  z
    .object({
      promptTokenCount: z.number(),
      candidatesTokenCount: z.number().optional(),
      thoughtsTokenCount: z.number().optional(),
      cachedContentTokenCount: z.number().optional(),
    })
    .transform((usage) => ({
      inputTokens: usage.promptTokenCount,
      outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
      cachedInputTokens: usage.cachedContentTokenCount ?? 0,
    })),
]);
const jsonArray = z.array(z.json());
const usageKeys = new Set(["usage", "usageMetadata"]);

/** The largest usage any `usage` or `usageMetadata` object in a JSON value reports. */
function usageIn(value: z.infer<typeof jsonBody>[string], found: TokenUsage | undefined) {
  let best = found;
  const array = jsonArray.safeParse(value);
  if (array.success) {
    for (const item of array.data) best = usageIn(item, best);
    return best;
  }
  const object = jsonBody.safeParse(value);
  if (!object.success) return best;
  for (const [key, item] of Object.entries(object.data)) {
    const usage = usageKeys.has(key) ? reportedUsage.safeParse(item) : undefined;
    if (usage?.success)
      best = {
        inputTokens: Math.max(best?.inputTokens ?? 0, usage.data.inputTokens),
        outputTokens: Math.max(best?.outputTokens ?? 0, usage.data.outputTokens),
        cachedInputTokens: Math.max(best?.cachedInputTokens ?? 0, usage.data.cachedInputTokens),
      };
    else best = usageIn(item, best);
  }
  return best;
}

// Cache creation is not represented by TokenUsage's ordinary/cache-read rates.
function cacheWritesIn(value: z.infer<typeof jsonBody>[string]): boolean {
  const array = jsonArray.safeParse(value);
  if (array.success) return array.data.some(cacheWritesIn);
  const object = jsonBody.safeParse(value);
  if (!object.success) return false;
  return Object.entries(object.data).some(([key, item]) => {
    const count = z.number().positive().safeParse(item);
    return (
      (["cache_write_tokens", "cache_creation_input_tokens"].includes(key) && count.success) ||
      cacheWritesIn(item)
    );
  });
}

/**
 * The tokens a provider's response reports, from a JSON body or every event of a server-sent
 * event stream (streams report input and output in different events, so each is the largest
 * seen). Undefined when the response reports none.
 */
export function reportedUsageOf(
  text: string,
  conservativeCacheWrites = false,
): TokenUsage | undefined {
  const documents = text.trimStart().startsWith("{")
    ? [text]
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
  if (conservativeCacheWrites) {
    for (const document of documents) {
      try {
        const terminal = z
          .object({
            type: z.literal("response.completed"),
            response: z.object({
              service_tier: z.string().optional(),
              usage: z.object({
                input_tokens: z.number().int().nonnegative(),
                output_tokens: z.number().int().nonnegative(),
                input_tokens_details: cachedDetails,
              }),
            }),
          })
          .safeParse(JSON.parse(document));
        if (!terminal.success || cacheWritesIn(z.json().parse(JSON.parse(document)))) continue;
        if (
          terminal.data.response.service_tier &&
          !["default", "auto"].includes(terminal.data.response.service_tier)
        )
          return undefined;
        const usage = terminal.data.response.usage;
        return {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
        };
      } catch {
        /* Incomplete and nonterminal events cannot release an uncertain hold. */
      }
    }
    return undefined;
  }
  let usage: TokenUsage | undefined;
  for (const document of documents) {
    try {
      const value = z.json().parse(JSON.parse(document));
      if (conservativeCacheWrites && cacheWritesIn(value)) return undefined;
      usage = usageIn(value, usage);
    } catch {
      // A non-JSON event such as `[DONE]` reports nothing.
    }
  }
  return usage;
}

/** Which paid provider a WebSocket reaches: Codex's Responses socket, or OpenAI's. */
export function classifyPaidSocket(url: URL): string | undefined {
  if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex"))
    return "openai-codex";
  if (url.hostname === "api.openai.com") return "openai";
  return undefined;
}

const socketRequest = z.object({ type: z.literal("response.create"), model: z.string() });
const socketCompletion = z.object({
  type: z.enum(["response.completed", "response.done", "response.incomplete", "response.failed"]),
});

/** The model a `response.create` message asks for, or undefined for any other message. */
export function socketRequestModel(text: string): string | undefined {
  try {
    const request = socketRequest.safeParse(JSON.parse(text));
    return request.success ? request.data.model : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a message ends a response, with the usage it reports. */
export function socketCompletionOf(
  text: string,
  conservativeCacheWrites = false,
): { done: false } | { done: true; usage: TokenUsage | undefined } {
  try {
    if (!socketCompletion.safeParse(JSON.parse(text)).success) return { done: false };
  } catch {
    return { done: false };
  }
  return { done: true, usage: reportedUsageOf(text, conservativeCacheWrites) };
}

/**
 * The models a live evaluation can run, each through the provider the owner already pays for
 * rather than through the gateway: Anthropic's API for Claude, Google's API for Gemini, OpenAI's (by key or ChatGPT sign-in)
 * for GPT, OpenCode Go for GLM. A spec is `<provider>/<model id>`, and the id is passed to the provider unchanged.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { costOf, priceOf, requirePaidRun } from "@quietlabs/development-support/spend-guard";
import { z } from "zod";
import { codexCredential, codexModel } from "./codex";

const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/v1";

const providers = {
  anthropic: {
    key: "ANTHROPIC_API_KEY",
    create: (apiKey: string, id: string) => createAnthropic({ apiKey })(id),
  },
  google: {
    key: "GEMINI_API_KEY",
    create: (apiKey: string, id: string) => createGoogleGenerativeAI({ apiKey })(id),
  },
  openai: {
    key: "OPENAI_API_KEY",
    create: (apiKey: string, id: string) => createOpenAI({ apiKey }).responses(id),
  },
  // A ChatGPT sign-in rather than an API key: the stored `codex-oauth` JSON (see codex.ts).
  "openai-codex": {
    key: "CODEX_OAUTH",
    create: (credential: string, id: string) =>
      codexModel(codexCredential.parse(JSON.parse(credential)), id),
  },
  "opencode-go": {
    key: "OPENCODE_API_KEY",
    // Go refuses a request without a session id (400 `MissingSessionID`); one per model instance.
    create: (apiKey: string, id: string) =>
      createOpenAICompatible({
        name: "opencode-go",
        baseURL: OPENCODE_GO_BASE_URL,
        apiKey,
        headers: { "x-opencode-session": crypto.randomUUID() },
      })(id),
  },
} as const;

const providerName = z.enum(["anthropic", "google", "openai", "openai-codex", "opencode-go"]);

export const modelSpec = z
  .string()
  .regex(
    /^(anthropic|google|openai|openai-codex|opencode-go)\/[\w.-]+$/,
    "Expected <anthropic|google|openai|openai-codex|opencode-go>/<model>",
  );

/**
 * What a run cost in US dollars at list price, from the spend guard's price table: `cached` input
 * tokens (part of `input`) at the cache-read rate. Subscription-billed providers (Codex, OpenCode
 * Go) are priced at list too, so their costs compare with the rest. Null for an unpriced model.
 * `usage` sums a run's calls, each far below a long-input threshold, so it pays the base rates.
 */
export function cost(
  spec: string,
  usage: { input: number; cached?: number; output: number; total?: number } | null | undefined,
) {
  const price = priceOf(spec);
  if (!price || !usage) return null;
  return costOf(
    { ...price, longInput: undefined },
    {
      inputTokens: usage.input,
      cachedInputTokens: usage.cached,
      outputTokens: usage.output,
    },
  );
}

/** The environment variable holding each provider's key, so a caller can collect them up front. */
export function keyName(spec: string) {
  return providers[providerName.parse(spec.split("/")[0])].key;
}

export function languageModel(spec: string, apiKey: string): LanguageModel {
  requirePaidRun(`The ${spec} evaluation model`);
  const [provider, ...rest] = modelSpec.parse(spec).split("/");
  return providers[providerName.parse(provider)].create(apiKey, rest.join("/"));
}

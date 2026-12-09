/**
 * Quiet's packaged agent's model on pi, reached through the benchmark proxy in its backend's
 * dialect (`dialectOf`): OpenCode Go's models over Chat Completions, OpenAI's over Responses. A
 * model pi's catalogue knows keeps its catalogue entry (its reasoning levels, image input and
 * request quirks), pointed at the proxy.
 */
import type { StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { streamSimple as streamChat } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import type { BrowserAgentModel } from "@quietlabs/browser-actions/agent";
import { dialectOf } from "../chat/protocol";
import { BENCH_PURPOSE_HEADER, type QuietModelOptions } from "./quiet";

/** Retries per model call, as the AI SDK's default gave the agent before. */
const MAX_RETRIES = 2;

/**
 * What the proxy's Responses backend takes. It forwards to the Codex backend, which, unlike
 * api.openai.com, takes the tools and the reasoning effort as request fields: pi's catalogue would
 * declare them in `additional_tools` and `configuration_update` input items, which ChatGPT sign-in
 * rejects.
 */
const CODEX_COMPAT = {
  supportsMidConvoSystemMessages: false,
  supportsAdditionalTools: false,
  supportsMidConvoEffort: false,
};

/** The catalogue entry for `id`, or one built for a model the catalogue does not list. */
function modelEntry(id: string, chat: boolean, baseUrl: string): Model<Api> {
  const catalogue: Record<string, Model<Api>> = chat ? OPENCODE_GO_MODELS : OPENAI_MODELS;
  const known = catalogue[id];
  if (known)
    return chat
      ? { ...known, baseUrl }
      : { ...known, baseUrl, compat: { ...known.compat, ...CODEX_COMPAT } };
  return {
    id,
    name: id,
    api: chat ? "openai-completions" : "openai-responses",
    provider: chat ? "opencode-go" : "openai",
    baseUrl,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_000,
    ...(chat ? {} : { compat: CODEX_COMPAT }),
  };
}

export function quietAgentModel(run: QuietModelOptions): BrowserAgentModel {
  const chat = dialectOf(run.model) === "chat";
  const stream = chat ? streamChat : streamResponses;
  const streamFn: StreamFn = (model, context, options) =>
    stream(model as never, context, {
      ...options,
      apiKey: run.token,
      maxRetries: MAX_RETRIES,
      // pi's simple stream drops `serviceTier`, so the tier is set on the request itself.
      ...(run.serviceTier
        ? {
            onPayload: async (params: unknown, payloadModel: Model<Api>) => {
              const given = (await options?.onPayload?.(params, payloadModel)) ?? params;
              return { ...(given as object), service_tier: run.serviceTier };
            },
          }
        : {}),
      ...(run.purpose ? { headers: { [BENCH_PURPOSE_HEADER]: run.purpose } } : {}),
      ...(run.fetch ? { fetch: run.fetch } : {}),
    });
  return {
    model: modelEntry(run.model, chat, run.apiUrl),
    streamFn,
    thinkingLevel: run.reasoningEffort as ThinkingLevel,
    // The Codex backend routes a request by its prompt cache key (see `responsesModel`); the
    // proxy sets OpenCode's session header itself.
    ...(chat ? {} : { sessionId: run.promptCacheKey }),
  };
}

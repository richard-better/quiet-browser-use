/**
 * Quiet: the browser service from `packages/browser` behind its three model tools, driven by the
 * same tool loop Track A's `journey` backend uses (`runToolJourney`), with the model reached
 * through the benchmark proxy in its backend's dialect (`quietModel`).
 */
import type { ServiceTier } from "../spend-guard";
import { appendFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { wrapLanguageModel } from "ai";
import { startTestBrowserService } from "@quietlabs/browser/testing/service";
import browserPackage from "../../../packages/browser/package.json" with { type: "json" };
import patchrightPackage from "patchright/package.json" with { type: "json" };
import { runToolJourney } from "../journey/tool-journey";
import type { JourneyTrace } from "../journey/prompt";
import { dialectOf } from "../chat/protocol";
import type { Arm, ArmResult } from "./arm";

/** The header that marks a request as one of an agent's own checks (see `QuietModelOptions`). */
export const BENCH_PURPOSE_HEADER = "x-bench-purpose";

/** What Quiet's model needs from a run; `fetch` lets a replay serve recorded replies. */
export type QuietModelOptions = {
  /** The proxy's `/v1` base URL, which serves both dialects. */
  apiUrl: string;
  token: string;
  model: string;
  reasoningEffort: string;
  /** A paid service tier: `priority`, Codex's fast mode, or gpt-6.2-sol's `ultrafast`. */
  serviceTier?: ServiceTier;
  /** One conversation's key, the same on each of its requests (see `quietModel`). */
  promptCacheKey: string;
  /**
   * `check` marks a model the agent uses to check its own steps and answer. The proxy meters its
   * calls but keeps their text out of the evidence and their calls out of the action history, since
   * a check's request quotes the agent's own answer back to it.
   */
  purpose?: "check";
  fetch?: typeof globalThis.fetch;
};

/** Quiet's model in the dialect its backend speaks (`dialectOf`). */
export function quietModel(run: QuietModelOptions) {
  return dialectOf(run.model) === "chat" ? chatModel(run) : responsesModel(run);
}

const headersOf = (run: QuietModelOptions) =>
  run.purpose ? { headers: { [BENCH_PURPOSE_HEADER]: run.purpose } } : {};

/**
 * A Chat Completions model, for OpenCode Go. Tool results keep their images as image parts:
 * without `supportsMultiPartToolContent` the SDK sends a screenshot as base64 text, which the
 * model cannot see and bills as tens of thousands of tokens. The proxy sets the session header,
 * which OpenCode keys its cache on, so there is no prompt cache key to send.
 */
function chatModel(run: QuietModelOptions) {
  const provider = createOpenAICompatible({
    name: "opencode",
    baseURL: run.apiUrl,
    apiKey: run.token,
    supportsMultiPartToolContent: true,
    ...headersOf(run),
    ...(run.fetch ? { fetch: run.fetch } : {}),
  });
  return wrapLanguageModel({
    model: provider.chatModel(run.model),
    middleware: {
      specificationVersion: "v4",
      async transformParams({ params }) {
        return {
          ...params,
          providerOptions: {
            ...params.providerOptions,
            opencode: {
              ...params.providerOptions?.opencode,
              reasoningEffort: run.reasoningEffort,
            },
          },
        };
      },
    },
  });
}

function responsesModel(run: QuietModelOptions) {
  const provider = createOpenAI({
    baseURL: run.apiUrl,
    apiKey: run.token,
    ...headersOf(run),
    ...(run.fetch ? { fetch: run.fetch } : {}),
  });
  // The Codex backend stores nothing, so the SDK must send reasoning back inline rather than by
  // reference; the effort is set here as the other arms set theirs. A request without a
  // prompt_cache_key gets a random one from the backend, which routes it to a cache that has
  // never seen the conversation: in the 2026-11-16 batches Quiet's prompts repeated about 80% of
  // the previous request, yet 8% of its input was served from cache, mostly a 2,048-token system
  // prefix. One key per run keeps a run's requests on one cache, as the Codex CLI's conversation
  // id does.
  return wrapLanguageModel({
    model: provider.responses(run.model),
    middleware: {
      specificationVersion: "v4",
      async transformParams({ params }) {
        return {
          ...params,
          providerOptions: {
            ...params.providerOptions,
            openai: {
              ...params.providerOptions?.openai,
              store: false,
              reasoningEffort: run.reasoningEffort,
              reasoningSummary: "auto",
              promptCacheKey: run.promptCacheKey,
            },
          },
        };
      },
    },
  });
}

export const quietArm: Arm = {
  name: "quiet",
  async version() {
    return `@quietlabs/browser ${browserPackage.version} at this checkout's revision, patchright ${patchrightPackage.version}`;
  },
  async check() {},
  async run(run) {
    const tracePath = join(run.traceDirectory, "quiet-trace.jsonl");
    await writeFile(tracePath, "", { mode: 0o600 });
    const service = await startTestBrowserService({
      stateDirectory: run.directory,
      identities: ["temporary"],
      headless: run.chromium.headless,
      executablePath: run.chromium.executablePath,
    });
    try {
      const browser = service.capability("benchmark");
      const result = await runToolJourney({
        model: quietModel({
          apiUrl: run.endpoint.apiUrl,
          token: run.endpoint.token,
          model: run.model,
          reasoningEffort: run.reasoningEffort,
          promptCacheKey: randomUUID(),
        }),
        modelId: run.model,
        prompt: run.task,
        browser,
        maxTurns: run.maxSteps,
        signal: AbortSignal.any([AbortSignal.timeout(run.timeoutMs), run.signal]),
        onStep: async (step: JourneyTrace) => {
          if (step.result.observation) run.onPage?.({ url: step.result.observation.url });
          await appendFile(tracePath, JSON.stringify(step) + "\n");
        },
      });
      await browser.finish();
      const outcome: ArmResult = { final: result.final, steps: result.steps };
      if (result.failure) {
        outcome.status = result.failure;
        outcome.error = result.error;
        outcome.failure = result.failure === "interrupted" ? "timeout" : "agent-error";
      } else if (result.steps >= run.maxSteps && !result.final.trim()) {
        outcome.failure = "step-limit";
        outcome.status = "max_steps";
      }
      return outcome;
    } finally {
      await service.close();
    }
  },
};

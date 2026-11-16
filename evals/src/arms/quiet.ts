/**
 * Quiet: the browser service from `packages/browser` behind its three model tools, driven by the
 * same tool loop Track A's `journey` backend uses (`runToolJourney`), with the model reached
 * through the benchmark proxy as an api.openai.com Responses model.
 */
import { appendFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel } from "ai";
import { startTestBrowserService } from "@quietlabs/browser/testing/service";
import browserPackage from "../../../packages/browser/package.json" with { type: "json" };
import patchrightPackage from "patchright/package.json" with { type: "json" };
import { runToolJourney } from "../../../packages/browser/evals/shared/tool-journey";
import type { JourneyTrace } from "../../../packages/browser/evals/shared/gemini";
import type { Arm, ArmResult } from "./arm";

/** What Quiet's model needs from a run; `fetch` lets a replay serve recorded replies. */
/** The header that marks a request as one of an agent's own checks (see `QuietModelOptions`). */
export const BENCH_PURPOSE_HEADER = "x-bench-purpose";

export type QuietModelOptions = {
  responsesUrl: string;
  token: string;
  model: string;
  reasoningEffort: string;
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

export function quietModel(run: QuietModelOptions) {
  const provider = createOpenAI({
    baseURL: run.responsesUrl,
    apiKey: run.token,
    ...(run.purpose ? { headers: { [BENCH_PURPOSE_HEADER]: run.purpose } } : {}),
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
          responsesUrl: run.endpoint.responsesUrl,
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

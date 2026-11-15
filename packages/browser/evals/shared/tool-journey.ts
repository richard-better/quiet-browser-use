/**
 * The generating journey, for any model the gateway serves. `runGeminiJourney` speaks Google's
 * REST API directly - thought signatures, `functionDeclarations`, inline image parts - so it can
 * never run a second model, and a comparison that changes both the loop and the provider at once
 * proves nothing. This runs the same three tools, the same system prompt and the same guard
 * through the AI SDK, so the only difference between two runs of it is the model id.
 *
 * It is not a replacement for `runGeminiJourney`: it does not return screenshots to the model, so
 * a task that can only be finished by clicking a coordinate is out of reach here. That keeps one
 * code path for every model rather than a per-provider image encoding, and it matches what the Jev
 * loop can reach, which is what this arm is being compared against.
 */
import { generateText, stepCountIs, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import {
  BrowserModelContext,
  browserModelToolsFor,
  resolveBrowserModelCall,
  type BrowserCapability,
  type BrowserIdentity,
  type BrowserInput,
  type BrowserResult,
} from "@quietlabs/browser-contract";
import { journeySystemPrompt, type JourneyTrace } from "./gemini";

const presentationOptions = z.object({
  full: z.boolean().optional(),
  includeObservation: z.boolean().optional(),
});

/**
 * The three tools the runtime exposes, wired to one browser and offering only the identities its
 * run may open pages as. `endTurn` clears the guard that
 * refuses later calls in a turn whose earlier call changed the page or left it uncertain, the
 * same rule `runGeminiJourney` applies to a batch of calls in one response.
 */
export function browserToolSet(options: {
  browser: BrowserCapability;
  identities: readonly BrowserIdentity[];
  trace: JourneyTrace[];
  onStep?: (step: JourneyTrace) => Promise<void>;
  onPhase?: (phase: string) => void;
  signal?: AbortSignal;
}) {
  const modelContext = new BrowserModelContext();
  let stopped = false;
  const tools: ToolSet = Object.fromEntries(
    Object.entries(browserModelToolsFor(options.identities)).map(([name, definition]) => [
      name,
      {
        description: definition.description,
        inputSchema: definition.schema,
        async execute(input: BrowserInput) {
          options.onPhase?.("browser-tool");
          let result: BrowserResult;
          if (stopped)
            result = {
              status: "failed",
              message:
                "Batch stopped after changed or uncertain state. Observe current state before continuing.",
            };
          else
            try {
              const call = resolveBrowserModelCall(name, input);
              result = await options.browser.execute(call.name, call.input, options.signal);
            } catch (error) {
              result = {
                status: "failed",
                message: `Invalid browser tool input: ${error instanceof Error ? error.message : "validation failed"}`,
              };
            }
          const step = { tool: name, input, result };
          options.trace.push(step);
          options.onPhase?.("trace-write");
          await options.onStep?.(step);
          options.onPhase?.("model-call");
          const presentation = presentationOptions.safeParse(input);
          const presented = modelContext.present(result, {
            fullObservation:
              name === "browser_observe" && presentation.success && presentation.data.full === true,
            includeCodeObservation:
              name === "browser_run" &&
              presentation.success &&
              presentation.data.includeObservation === true,
          });
          if (
            result.observation?.dialog !== undefined ||
            result.status !== "succeeded" ||
            JSON.stringify(input).includes("navigate") ||
            (name === "browser_manage" && JSON.stringify(input).includes('"open"'))
          )
            stopped = true;
          return JSON.parse(JSON.stringify(presented));
        },
      },
    ]),
  );
  return {
    tools,
    endTurn: () => {
      stopped = false;
    },
  };
}

export async function runToolJourney(options: {
  /** Injected rather than built from a key, so a caller chooses the provider and the model. */
  model: LanguageModel;
  /** Named by the caller: a model instance's own id is not the id the report should carry. */
  modelId: string;
  prompt: string;
  /** A run's browser, which says what identities it was admitted with. */
  browser: BrowserCapability & {
    identities(signal?: AbortSignal): Promise<readonly BrowserIdentity[]>;
  };
  maxTurns?: number;
  /** Retries per model call; the SDK backs off exponentially from two seconds. */
  maxRetries?: number;
  onStep?: (step: JourneyTrace) => Promise<void>;
  signal?: AbortSignal;
  redact?: (text: string) => string;
}) {
  const started = Date.now();
  const modelId = options.modelId;
  const redact = options.redact ?? ((text: string) => text);
  const trace: JourneyTrace[] = [];
  let phase = "browser-admission";
  // Summed per finished step, so a run that fails partway still reports what it spent.
  const spent = { input: 0, cached: 0, output: 0, total: 0 };
  try {
    const { tools, endTurn } = browserToolSet({
      browser: options.browser,
      identities: await options.browser.identities(options.signal),
      trace,
      onStep: options.onStep,
      onPhase: (next) => {
        phase = next;
      },
      signal: options.signal,
    });
    phase = "model-call";
    const signals = [AbortSignal.timeout(300_000)];
    if (options.signal) signals.push(options.signal);
    const result = await generateText({
      model: options.model,
      system: journeySystemPrompt("guarded"),
      prompt: options.prompt,
      tools,
      stopWhen: stepCountIs(options.maxTurns ?? 25),
      maxRetries: options.maxRetries ?? 2,
      abortSignal: AbortSignal.any(signals),
      onStepFinish(step) {
        spent.input += step.usage.inputTokens ?? 0;
        spent.cached += step.usage.inputTokenDetails.cacheReadTokens ?? 0;
        spent.output += step.usage.outputTokens ?? 0;
        spent.total += step.usage.totalTokens ?? 0;
        endTurn();
      },
    });
    return {
      configuredModel: modelId,
      modelVersion: modelId,
      usage: {
        input: result.totalUsage.inputTokens ?? 0,
        cached: result.totalUsage.inputTokenDetails.cacheReadTokens ?? 0,
        output: result.totalUsage.outputTokens ?? 0,
        total: result.totalUsage.totalTokens ?? 0,
      },
      cost: null,
      trace,
      final: result.text,
      milliseconds: Date.now() - started,
      steps: result.steps.length,
    };
  } catch (error) {
    return {
      configuredModel: modelId,
      modelVersion: modelId,
      usage: spent,
      cost: null,
      trace,
      final: "",
      failure: options.signal?.aborted
        ? "interrupted"
        : `${phase === "model-call" ? "provider" : phase}-failure`,
      error: redact(String(error)),
      milliseconds: Date.now() - started,
      steps: trace.length,
    };
  }
}

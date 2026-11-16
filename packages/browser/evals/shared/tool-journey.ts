/**
 * The generating journey, for any model the gateway serves. `runGeminiJourney` speaks Google's
 * REST API directly - thought signatures, `functionDeclarations`, inline image parts - so it can
 * never run a second model, and a comparison that changes both the loop and the provider at once
 * proves nothing. This runs the same three tools, the same system prompt and the same guard
 * through the AI SDK, so the only difference between two runs of it is the model id.
 *
 * A screenshot reaches the model as Quiet's runtime sends it (`browserToolResult` in
 * `packages/runtime/src/features/browser/result.ts`): the presented result as text, and the image
 * beside it as a native image part, which the AI SDK encodes for each provider. Only the newest
 * `SCREENSHOTS_IN_CONTEXT` stay in the request; older ones become a line saying so, so a run that
 * takes many screenshots does not resend them all on every call. A page's text leaves the
 * request once a later observation of its tab supersedes it (`collapseSupersededPages`), so a
 * request carries one page per tab, as the competitors' agents carry the slices they printed.
 */
import {
  generateText,
  stepCountIs,
  type LanguageModel,
  type ModelMessage,
  type ToolResultPart,
  type ToolSet,
} from "ai";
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
import { collapseSupersededPages } from "./page-history";

const presentationOptions = z.object({
  full: z.boolean().optional(),
  includeObservation: z.boolean().optional(),
});

/** Enough to compare the page before and after a visual action. */
export const SCREENSHOTS_IN_CONTEXT = 2;

/** A tool call's result as the model gets it: the presented result, and its screenshot if any. */
type ModelFacing = {
  presented: z.infer<ReturnType<typeof z.json>>;
  image?: { mediaType: string; data: string };
};

function modelOutput({ presented, image }: ModelFacing): ToolResultPart["output"] {
  if (!image) return { type: "json", value: presented };
  return {
    type: "content",
    value: [
      { type: "text", text: JSON.stringify(presented) },
      { type: "file", mediaType: image.mediaType, data: { type: "data", data: image.data } },
    ],
  };
}

const isImage = (part: { type: string; mediaType?: string }) =>
  part.type === "file" && part.mediaType?.startsWith("image/") === true;

/**
 * `messages` with every screenshot but the newest `keep` replaced by a line saying it was left
 * out, the way the runtime keeps the newest images when a request would carry too many.
 */
export function keepNewestScreenshots(messages: ModelMessage[], keep = SCREENSHOTS_IN_CONTEXT) {
  let kept = 0;
  return messages
    .toReversed()
    .map((message): ModelMessage => {
      if (message.role !== "tool") return message;
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "tool-result" || part.output.type !== "content") return part;
          const { value } = part.output;
          if (!value.some(isImage)) return part;
          return {
            ...part,
            output: {
              ...part.output,
              value: value.map((item) => {
                if (!isImage(item)) return item;
                if (kept++ < keep) return item;
                return {
                  type: "text" as const,
                  text: `[Screenshot from this ${part.toolName} result left out to keep the request small. Take a new screenshot to see the page.]`,
                };
              }),
            },
          };
        }),
      };
    })
    .toReversed();
}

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
        toModelOutput: ({ output }: { output: ModelFacing }) => modelOutput(output),
        async execute(input: BrowserInput): Promise<ModelFacing> {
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
          // Code's own screenshots carry no data; the result's observation keeps the image.
          const screenshot = result.observation?.screenshot;
          return {
            presented: JSON.parse(JSON.stringify(presented)),
            ...(screenshot?.data
              ? { image: { mediaType: screenshot.mimeType, data: screenshot.data } }
              : {}),
          };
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
      prepareStep: ({ messages }) => ({
        messages: collapseSupersededPages(keepNewestScreenshots(messages)),
      }),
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

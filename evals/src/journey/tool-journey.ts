/** Quiet's three-tool adapter for the shared benchmark tool loop. */
import { type LanguageModel, type ToolResultPart, type ToolSet } from "ai";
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
import { codeGuidance, type JourneyTrace } from "./prompt";
import { collapseSupersededPages } from "./page-history";
import { runSurfaceJourney } from "./surface-journey";
export {
  runSurfaceJourney,
  keepNewestScreenshots,
  SCREENSHOTS_IN_CONTEXT,
  type ToolSurface,
} from "./surface-journey";

/** Quiet's turn guard follows navigation calls, not words in extracted values. */
export function quietChangedPage(name: string, input: BrowserInput, result: BrowserResult) {
  const call = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return (
    result.observation?.dialog !== undefined ||
    result.status !== "succeeded" ||
    (name === "browser_manage" && call.operation === "open") ||
    (name === "browser_run" &&
      typeof call.code === "string" &&
      /(?:type\s*:\s*["']navigate["']|\.goto\s*\()/.test(call.code))
  );
}

const presentationOptions = z.object({
  full: z.boolean().optional(),
  includeObservation: z.boolean().optional(),
});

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
          if (quietChangedPage(name, input, result)) stopped = true;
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
    guidance: codeGuidance,
    trimHistory: collapseSupersededPages,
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
  /** Ends the journey; a run's time limit is the caller's, carried here. */
  signal?: AbortSignal;
  redact?: (text: string) => string;
}) {
  const started = Date.now();
  const modelId = options.modelId;
  const trace: JourneyTrace[] = [];
  let phase = "browser-admission";
  // Summed per finished step, so a run that fails partway still reports what it spent.
  const spent = { input: 0, cached: 0, output: 0, total: 0 };
  try {
    const surface = browserToolSet({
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
    return await runSurfaceJourney({ ...options, surface, trace, phase: () => phase, started });
  } catch (error) {
    return {
      configuredModel: modelId,
      modelVersion: modelId,
      usage: spent,
      cost: null,
      trace,
      final: "",
      failure: options.signal?.aborted ? "interrupted" : `${phase}-failure`,
      error: (options.redact ?? String)(String(error)),
      milliseconds: Date.now() - started,
      steps: trace.length,
    };
  }
}

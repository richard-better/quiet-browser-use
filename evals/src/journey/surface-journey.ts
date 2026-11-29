/** The plain tool loop shared by Quiet and Browse. Each surface owns its tool semantics. */
import { generateText, stepCountIs, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { journeySystemPrompt } from "./prompt";

/** A bound tool surface owns its guidance, result mapping and history policy, never the loop. */
export interface ToolSurface {
  tools: ToolSet;
  guidance: string;
  trimHistory(messages: ModelMessage[]): ModelMessage[];
  endTurn(): void;
  /** Handoffs end a run when no owner is present. */
  terminal?: () => string | undefined;
}

/** Enough to compare the page before and after a visual action. */
export const SCREENSHOTS_IN_CONTEXT = 2;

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

/** Every surface shares the task prompt, model, step limit, images, retries and metering. */
export async function runSurfaceJourney<Trace = unknown>(options: {
  model: LanguageModel;
  modelId: string;
  prompt: string;
  surface: ToolSurface;
  trace?: Trace[];
  maxTurns?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  redact?: (text: string) => string;
  phase?: () => string;
  started?: number;
}) {
  const started = options.started ?? Date.now();
  const modelId = options.modelId;
  const trace = options.trace ?? [];
  const spent = { input: 0, cached: 0, output: 0, total: 0 };
  const { tools, endTurn } = options.surface;
  try {
    const result = await generateText({
      model: options.model,
      system: journeySystemPrompt("guarded", options.surface.guidance),
      prompt: options.prompt,
      tools,
      stopWhen: [stepCountIs(options.maxTurns ?? 25), () => Boolean(options.surface.terminal?.())],
      prepareStep: ({ messages }) => ({
        messages: options.surface.trimHistory(keepNewestScreenshots(messages)),
      }),
      maxRetries: options.maxRetries ?? 2,
      abortSignal: options.signal,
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
      final: options.surface.terminal?.() ?? result.text,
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
        : `${options.phase?.() && options.phase() !== "model-call" ? options.phase() : "provider"}-failure`,
      error: (options.redact ?? String)(String(error)),
      milliseconds: Date.now() - started,
      steps: trace.length,
    };
  }
}

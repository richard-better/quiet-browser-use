import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
// A static import, so a compiled binary carries the version instead of resolving the package.
import patchrightPackage from "patchright/package.json" with { type: "json" };
import type { BrowserResult, BrowserTiming } from "@quietlabs/browser-contract";
import { BrowserFailure, BrowserTimeout } from "./task";
import type { LocalTraceOutcome, LocalTracing } from "@quietlabs/telemetry/local-tracing";

const driverVersion = z.object({ version: z.string().min(1) }).parse(patchrightPackage).version;

/**
 * Why a browser step failed, as a fixed label that is safe in a trace: the error's own message can
 * hold page addresses or content, so it never leaves the process.
 */
// eslint-disable-next-line anti-slop/no-unknown-parameters -- Anything a browser step throws is reduced to a fixed label.
export function browserErrorKind(error: unknown) {
  if (error instanceof BrowserTimeout) return "timeout";
  if (error instanceof BrowserFailure) return "rejected";
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (name === "TimeoutError") return "timeout";
  if (/has been closed|target closed|connection closed|disconnected/iu.test(message))
    return "browser_disconnected";
  if (/econnrefused|failed to connect|unreachable|enoent/iu.test(message)) return "unreachable";
  return "unexpected";
}

type Trace = {
  start: number;
  errorKind?: string;
  spans: BrowserTiming["spans"];
  browsers: Set<string | null>;
  signal?: AbortSignal;
};
function spanOutcome(aborted: boolean | undefined, succeeded: boolean): LocalTraceOutcome {
  if (aborted) return "cancelled";
  return succeeded ? "ok" : "error";
}

export class BrowserTimings {
  private readonly current = new AsyncLocalStorage<Trace>();

  constructor(private readonly localTracing?: LocalTracing) {}

  async run(
    operation: () => Promise<BrowserResult>,
    operationName: string,
    signal?: AbortSignal,
  ): Promise<BrowserResult> {
    const startedAt = Date.now();
    const trace: Trace = {
      start: performance.now(),
      spans: [],
      browsers: new Set(),
      signal,
    };
    const operationSpan = this.localTracing?.start("browser.tool", { operation: operationName });
    let outcome: "ok" | "error" | "cancelled" = "error";
    const execute = (): Promise<BrowserResult> =>
      this.current.run(trace, async (): Promise<BrowserResult> => {
        try {
          const result = await operation();
          outcome = spanOutcome(signal?.aborted, result.status === "succeeded");
          return {
            ...result,
            timing: {
              startedAt,
              durationMilliseconds: performance.now() - trace.start,
              driver: { name: "patchright", version: driverVersion },
              browserVersions: [...trace.browsers],
              observationBytes: result.observation
                ? Buffer.byteLength(JSON.stringify(result.observation))
                : null,
              observationTokens: null,
              spans: trace.spans.sort((a, b) => a.offsetMilliseconds - b.offsetMilliseconds),
            },
          };
        } finally {
          if (trace.errorKind) operationSpan?.attributes({ "browser.error.kind": trace.errorKind });
          operationSpan?.end(signal?.aborted ? "cancelled" : outcome);
        }
      });
    return operationSpan ? await operationSpan.with(execute) : await execute();
  }

  /** Records why the running operation failed on its spans. */
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- Anything a browser step throws is reduced to a fixed label.
  failed(error: unknown) {
    const trace = this.current.getStore();
    if (trace) trace.errorKind = browserErrorKind(error);
  }

  browser(version: string | undefined) {
    this.current.getStore()?.browsers.add(version ?? null);
  }

  async measure<T>(
    stage: BrowserTiming["spans"][number]["stage"],
    operation: () => Promise<T>,
  ): Promise<T> {
    const trace = this.current.getStore();
    if (!trace) return operation();
    const start = performance.now();
    let outcome: "completed" | "failed" = "failed";
    const span = this.localTracing?.start("browser.stage", { stage });
    try {
      const result = span ? await span.with(operation) : await operation();
      outcome = "completed";
      return result;
    } catch (error) {
      span?.attributes({ "browser.error.kind": browserErrorKind(error) });
      throw error;
    } finally {
      trace.spans.push({
        stage,
        offsetMilliseconds: start - trace.start,
        durationMilliseconds: performance.now() - start,
        outcome,
      });
      span?.end(spanOutcome(trace.signal?.aborted, outcome === "completed"));
    }
  }
}

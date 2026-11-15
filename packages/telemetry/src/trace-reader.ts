import { z } from "zod";
import { parseReports, type TraceReport } from "./trace-report.js";

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const maxResponseBytes = 8 * 1024 * 1024;
const requestTimeoutMs = 5_000;
const searchDepth = "50";
const traceIdPattern = /^[a-f0-9]{16,32}$/u;
const jsonValueSchema = z.json();

export type TraceReportReaderErrorKind = "unavailable" | "invalid-response" | "aborted";

export class TraceReportReaderError extends Error {
  constructor(
    readonly kind: TraceReportReaderErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TraceReportReaderError";
  }
}

export type TraceReportReader = {
  findRun(runId: string, startedAt: number, signal?: AbortSignal): Promise<TraceReport | undefined>;
  listRuns(
    startTimeMin: number,
    startTimeMax: number,
    signal?: AbortSignal,
  ): Promise<TraceReport[]>;
  getTrace(traceId: string, signal?: AbortSignal): Promise<TraceReport | undefined>;
};

function parseEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (cause) {
    throw new TypeError("The Jaeger query URL must be an HTTP loopback origin", { cause });
  }
  if (
    url.protocol !== "http:" ||
    !loopbackHosts.has(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new TypeError("The Jaeger query URL must be an HTTP loopback origin");
  return url;
}

function timestamp(value: number, label: string): string {
  if (!Number.isFinite(value))
    throw new TypeError(`${label} must be a finite timestamp in milliseconds`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime()))
    throw new TypeError(`${label} is outside the supported date range`);
  return date.toISOString();
}

function queryUrl(params: URLSearchParams): string {
  return `/api/v3/traces?${params.toString()}`;
}

function reportsFromBody(body: string): TraceReport[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  let input: unknown;
  try {
    input = JSON.parse(trimmed);
  } catch {
    try {
      input = trimmed
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
    } catch (cause) {
      throw new TraceReportReaderError("invalid-response", "Jaeger returned invalid JSON", {
        cause,
      });
    }
  }
  try {
    return parseReports(jsonValueSchema.parse(input));
  } catch (cause) {
    throw new TraceReportReaderError("invalid-response", "Jaeger returned invalid trace data", {
      cause,
    });
  }
}

function responseError(signal: AbortSignal | undefined, message: string, cause?: unknown) {
  if (signal?.aborted)
    return new TraceReportReaderError("aborted", "Jaeger trace request was aborted", { cause });
  return new TraceReportReaderError("unavailable", message, { cause });
}

async function responseBody(response: Response, signal?: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > maxResponseBytes) {
        void reader.cancel().catch(() => undefined);
        throw new TraceReportReaderError("invalid-response", "Jaeger response exceeds 8 MiB");
      }
      body += decoder.decode(result.value, { stream: true });
    }
    return body + decoder.decode();
  } catch (cause) {
    if (cause instanceof TraceReportReaderError) throw cause;
    throw responseError(signal, "Could not read the Jaeger response", cause);
  } finally {
    reader.releaseLock();
  }
}

/** Reads reports from a fixed local Jaeger query origin. */
export function createTraceReportReader(endpoint: string): TraceReportReader {
  const origin = parseEndpoint(endpoint);

  async function query(path: string, signal?: AbortSignal): Promise<TraceReport[]> {
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(new URL(path, origin), {
        signal: requestSignal,
        redirect: "error",
      });
    } catch (cause) {
      throw responseError(signal, "Local Jaeger is unavailable", cause);
    }
    // Jaeger answers a search or trace lookup that matches nothing with 404 "No traces found".
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return [];
    }
    if (!response.ok)
      throw new TraceReportReaderError("unavailable", `Jaeger returned HTTP ${response.status}`);
    return reportsFromBody(await responseBody(response, signal));
  }

  function runQuery(
    startTimeMin: number,
    startTimeMax: number,
    runId?: string,
    signal?: AbortSignal,
  ) {
    if (startTimeMin > startTimeMax)
      throw new TypeError("The Jaeger trace search start time must not exceed its end time");
    const params = new URLSearchParams({
      "query.serviceName": "runtime",
      "query.operationName": "quiet.agent.run",
      "query.searchDepth": searchDepth,
      "query.startTimeMin": timestamp(startTimeMin, "startTimeMin"),
      "query.startTimeMax": timestamp(startTimeMax, "startTimeMax"),
    });
    if (runId !== undefined) {
      if (!runId) throw new TypeError("runId must not be empty");
      params.set("query.attributes", JSON.stringify({ "quiet.run.id": runId }));
    }
    return query(queryUrl(params), signal);
  }

  return {
    async findRun(runId, startedAt, signal) {
      const reports = await runQuery(startedAt - 5 * 60_000, startedAt + 5 * 60_000, runId, signal);
      return reports.find((report) =>
        report.spans.some(
          (span) =>
            span.operation === "quiet.agent.run" && span.attributes["quiet.run.id"] === runId,
        ),
      );
    },
    listRuns(startTimeMin, startTimeMax, signal) {
      return runQuery(startTimeMin, startTimeMax, undefined, signal);
    },
    async getTrace(traceId, signal) {
      if (!traceIdPattern.test(traceId)) throw new TypeError("traceId must be a Jaeger trace ID");
      const reports = await query(`/api/v3/traces/${traceId}`, signal);
      return reports.find((report) => report.traceId === traceId);
    },
  };
}

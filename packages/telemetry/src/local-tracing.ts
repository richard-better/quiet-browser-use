import { AsyncLocalStorage } from "node:async_hooks";
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type SpanContext,
  type Tracer,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { AlwaysOnSampler, BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { z } from "zod";

export type LocalTraceOutcome = "ok" | "error" | "cancelled";
export type LocalTraceAttributes = Readonly<Record<string, string | number | boolean>>;

export type LocalTraceSpan = {
  readonly traceparent: string;
  with<T>(operation: () => T): T;
  attributes(attributes: LocalTraceAttributes): void;
  end(outcome?: LocalTraceOutcome): void;
};

export type LocalTracing = {
  start(
    name: string,
    attributes?: LocalTraceAttributes,
    parentTraceparent?: string,
  ): LocalTraceSpan;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
};

const activeContext = new AsyncLocalStorage<Context>();
const zeroTraceId = "0".repeat(32);
const zeroSpanId = "0".repeat(16);
const operationNamePattern = /^[A-Za-z][A-Za-z0-9._:/-]{0,95}$/u;
const otlpEnvironmentKeyPattern = /^OTEL_EXPORTER_OTLP(?:_|$)/u;
const attributeValueSchema = z.union([
  z.string().transform((value) => value.replace(/\p{Cc}/gu, " ").slice(0, 128)),
  z.number().finite(),
  z.boolean(),
]);
const attributesSchema = z.record(z.string(), attributeValueSchema);
const allowedAttributeKeys = new Set([
  "operation",
  "stage",
  "quiet.run.id",
  "quiet.parent_run.id",
  "quiet.operation.outcome",
  "browser.check.outcome",
  "browser.check.run_reason",
  "browser.error.kind",
  "quiet.model.error.kind",
  "quiet.retry.attempt",
  "gen_ai.conversation.id",
  "gen_ai.operation.name",
  "gen_ai.provider.name",
  "gen_ai.request.model",
  "gen_ai.response.model",
  "gen_ai.tool.name",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.cache_creation.input_tokens",
  "gen_ai.usage.cache_read.input_tokens",
  "gen_ai.usage.reasoning.output_tokens",
  "gen_ai.usage.total_tokens",
]);

function validateName(name: string, label: string) {
  if (!operationNamePattern.test(name)) {
    throw new TypeError(`${label} must be a short, static operation name`);
  }
  return name;
}

function validateAttributes(attributes: LocalTraceAttributes): Attributes {
  const validated: Attributes = {};
  const parsed = attributesSchema.safeParse(attributes);
  if (!parsed.success) return validated;
  for (const [key, value] of Object.entries(parsed.data))
    if (allowedAttributeKeys.has(key)) validated[key] = value;
  return validated;
}

function parseTraceparent(value: string): SpanContext | undefined {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u.exec(value);
  const traceId = match?.[1];
  const spanId = match?.[2];
  if (!match || !traceId || !spanId || traceId === zeroTraceId || spanId === zeroSpanId)
    return undefined;
  return {
    traceId,
    spanId,
    traceFlags: Number.parseInt(match[3]!, 16),
    isRemote: true,
  };
}

function formatTraceparent(spanContext: SpanContext): string {
  const flags = spanContext.traceFlags.toString(16).padStart(2, "0");
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}

function contextForTraceparent(traceparent: string): Context {
  const spanContext = parseTraceparent(traceparent);
  return spanContext ? trace.setSpanContext(ROOT_CONTEXT, spanContext) : ROOT_CONTEXT;
}

function validateLocalEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError("Local trace endpoint must be a valid HTTP URL");
  }

  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new TypeError("Local trace endpoint must use HTTP on localhost, 127.0.0.1, or ::1");
  }

  if (url.pathname === "" || url.pathname === "/") url.pathname = "/v1/traces";
  return url.toString();
}

function createExporter(url: string) {
  const inherited = Object.entries(process.env).filter(([key]) =>
    otlpEnvironmentKeyPattern.test(key),
  );
  for (const [key] of inherited) delete process.env[key];
  try {
    return new OTLPTraceExporter({ url, headers: {}, timeoutMillis: 5_000 });
  } finally {
    for (const [key, value] of inherited) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}

async function shutdownProvider(provider: TracerProvider): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      provider.shutdown(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 5_500);
      }),
    ]);
  } catch {
    // Local diagnostics must not prevent the runtime from shutting down.
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function runWithContext<T>(context: Context, operation: () => T): T {
  return activeContext.run(context, operation);
}

export function currentLocalTraceparent(): string | undefined {
  const spanContext = trace.getSpanContext(activeContext.getStore() ?? ROOT_CONTEXT);
  return spanContext && trace.isSpanContextValid(spanContext)
    ? formatTraceparent(spanContext)
    : undefined;
}

export function withLocalTraceparent<T>(traceparent: string | undefined, operation: () => T): T {
  const context = traceparent ? contextForTraceparent(traceparent) : ROOT_CONTEXT;
  return runWithContext(context, operation);
}

export function createLocalTracing(options: {
  serviceName: string;
  endpoint?: string;
}): LocalTracing | undefined {
  if (options.endpoint === undefined) return undefined;
  const endpoint = validateLocalEndpoint(options.endpoint);
  validateName(options.serviceName, "service name");

  const exporter = createExporter(endpoint);
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": options.serviceName }),
    sampler: new AlwaysOnSampler(),
    spanLimits: {
      attributeCountLimit: 64,
      attributeValueLengthLimit: 128,
      eventCountLimit: 0,
    },
    spanProcessors: [
      new BatchSpanProcessor({
        exporter,
        maxQueueSize: 512,
        maxExportBatchSize: 64,
        scheduledDelayMillis: 1_000,
        exportTimeoutMillis: 5_000,
      }),
    ],
  });
  const tracer: Tracer = provider.getTracer("assistant-app.local-tracing", "0.1.0");
  let shutdown: Promise<void> | undefined;

  return {
    start(name, attributes = {}, parentTraceparent) {
      if (shutdown) throw new Error("Local tracing is shut down");
      validateName(name, "span name");
      const parentContext = parentTraceparent
        ? contextForTraceparent(parentTraceparent)
        : (activeContext.getStore() ?? ROOT_CONTEXT);
      const span = tracer.startSpan(
        name,
        { kind: SpanKind.INTERNAL, attributes: validateAttributes(attributes) },
        parentContext,
      );
      let ended = false;

      return {
        get traceparent() {
          return formatTraceparent(span.spanContext());
        },
        with<T>(operation: () => T): T {
          const context = trace.setSpan(parentContext, span);
          return runWithContext(context, operation);
        },
        attributes(nextAttributes) {
          if (!ended) span.setAttributes(validateAttributes(nextAttributes));
        },
        end(outcome = "ok") {
          if (ended) return;
          if (outcome !== "ok" && outcome !== "error" && outcome !== "cancelled") {
            throw new TypeError("Local trace outcome is invalid");
          }
          span.setAttribute("quiet.operation.outcome", outcome);
          if (outcome === "ok") span.setStatus({ code: SpanStatusCode.OK });
          if (outcome === "error") span.setStatus({ code: SpanStatusCode.ERROR });
          span.end();
          ended = true;
        },
      };
    },
    flush() {
      return shutdown ? shutdown : provider.forceFlush();
    },
    shutdown() {
      shutdown ??= shutdownProvider(provider);
      return shutdown;
    },
  };
}

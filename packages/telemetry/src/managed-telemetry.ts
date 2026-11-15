import { SpanKind, SpanStatusCode, SeverityNumber, type Attributes } from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  TracerProvider,
  SamplingDecision,
  TraceIdRatioBasedSampler,
  type Sampler,
} from "@opentelemetry/sdk-trace";

import {
  assertSafeTelemetryAttributes,
  type TelemetryAttributes,
  TelemetryPseudonymizer,
} from "./privacy.js";

const axiomEuCentralEndpoint = "https://eu-central-1.aws.edge.axiom.co";
const correlationIdPattern = /^[A-Za-z0-9_-]{16,64}$/u;
const eventNamePattern = /^[a-z][a-z0-9]*(?:\.[a-z0-9]+){1,5}$/u;
/** The log severity of an event in each state. */
const eventSeverity = {
  failed: { severityNumber: SeverityNumber.ERROR, severityText: "ERROR" },
  denied: { severityNumber: SeverityNumber.WARN, severityText: "WARN" },
  succeeded: { severityNumber: SeverityNumber.INFO, severityText: "INFO" },
} satisfies Record<
  ManagedTelemetryEvent["state"],
  { severityNumber: SeverityNumber; severityText: string }
>;

/** The headers and URL the metric exporter sends with; exported for its test. */
export function axiomMetricExporterOptions(token: string, url: string) {
  return {
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Axiom-Metrics-Dataset": "quiet-production-metrics",
    },
    url,
  };
}

export type ManagedTelemetry = {
  flush(): Promise<void>;
  pseudonymizeAccount(identifier: string): string;
  pseudonymizeInstance(identifier: string): string;
  recordEvent(input: ManagedTelemetryEvent): void;
  recordHttpRequest(input: ManagedHttpRequest): void;
  recordReplication(input: ManagedReplicationObservation): void;
  shutdown(): Promise<void>;
};

export type ManagedTelemetryEvent = {
  correlationId?: string;
  errorType?: string;
  name: string;
  state: "denied" | "failed" | "succeeded";
};

export type ManagedHttpRequest = {
  correlationId: string;
  durationMilliseconds: number;
  errorType?: string;
  method: string;
  route: string;
  statusCode: number;
};

export type ManagedReplicationObservation = {
  bytes: number;
  dataset: "bootstrap" | "delta" | "history" | "receipt" | "run-stream" | "restore";
  durationMilliseconds: number;
  lagMilliseconds?: number;
  outcome: "accepted" | "conflict" | "failed" | "reset-required" | "succeeded";
  records: number;
};

export type AxiomTelemetryOptions = {
  allowedRoutes: readonly string[];
  environment: "development" | "production" | "test";
  pseudonymizationKey: string;
  region: string;
  serviceName: string;
  serviceVersion: string;
  successfulTraceSampleRatio?: number;
  token: string;
};

export function createAxiomTelemetry(options: AxiomTelemetryOptions): ManagedTelemetry {
  if (!options.token) throw new TypeError("Axiom ingest token is required.");
  const allowedRoutes = new Set(options.allowedRoutes);
  if (allowedRoutes.size !== options.allowedRoutes.length || allowedRoutes.size === 0) {
    throw new TypeError("Telemetry routes must be non-empty and unique.");
  }
  for (const route of allowedRoutes) validateRoute(route);
  const pseudonymizer = new TelemetryPseudonymizer(options.pseudonymizationKey);

  const resourceAttributes = safeAttributes({
    "cloud.region": options.region,
    "deployment.environment": options.environment,
    "service.name": options.serviceName,
    "service.version": options.serviceVersion,
  });
  const resource = resourceFromAttributes(resourceAttributes);
  const headers = { Authorization: `Bearer ${options.token}` };
  const traceProvider = new TracerProvider({
    resource,
    sampler: new OutcomeAwareSampler(options.successfulTraceSampleRatio ?? 0.1),
    spanLimits: {
      attributeCountLimit: 13,
      attributeValueLengthLimit: 128,
      eventCountLimit: 0,
    },
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          headers: { ...headers, "X-Axiom-Dataset": "quiet-production-traces" },
          url: `${axiomEuCentralEndpoint}/v1/traces`,
        }),
        exportTimeoutMillis: 10_000,
        maxExportBatchSize: 128,
        scheduledDelayMillis: 1_000,
      }),
    ],
  });
  const loggerProvider = new LoggerProvider({
    logRecordLimits: {
      attributeCountLimit: 13,
      attributeValueLengthLimit: 128,
    },
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({
          headers: { ...headers, "X-Axiom-Dataset": "quiet-production-logs" },
          url: `${axiomEuCentralEndpoint}/v1/logs`,
        }),
        exportTimeoutMillis: 10_000,
        maxExportBatchSize: 128,
        scheduledDelayMillis: 1_000,
      }),
    ],
    resource,
  });
  const metricReader = new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter(
      axiomMetricExporterOptions(options.token, `${axiomEuCentralEndpoint}/v1/metrics`),
    ),
    exportIntervalMillis: 60_000,
    exportTimeoutMillis: 10_000,
  });
  const meterProvider = new MeterProvider({
    readers: [metricReader],
    resource,
  });
  const tracer = traceProvider.getTracer(options.serviceName, options.serviceVersion);
  const logger = loggerProvider.getLogger(options.serviceName, options.serviceVersion);
  const meter = meterProvider.getMeter(options.serviceName, options.serviceVersion);
  const requestCount = meter.createCounter("quiet.http.server.request.count");
  const requestDuration = meter.createHistogram("quiet.http.server.request.duration", {
    unit: "ms",
  });
  const eventCount = meter.createCounter("quiet.event.count");
  const replicationBatchCount = meter.createCounter("quiet.replication.batch.count");
  const replicationBytes = meter.createHistogram("quiet.replication.batch.bytes", {
    unit: "By",
  });
  const replicationDuration = meter.createHistogram("quiet.replication.batch.duration", {
    unit: "ms",
  });
  const replicationLag = meter.createHistogram("quiet.replication.client.lag", {
    unit: "ms",
  });

  return {
    async flush() {
      await Promise.all([
        traceProvider.forceFlush(),
        loggerProvider.forceFlush({ timeoutMillis: 10_000 }),
        meterProvider.forceFlush({ timeoutMillis: 10_000 }),
      ]);
    },
    pseudonymizeAccount(identifier) {
      return pseudonymizer.pseudonymize("account", identifier);
    },
    pseudonymizeInstance(identifier) {
      return pseudonymizer.pseudonymize("instance", identifier);
    },
    recordEvent(input) {
      validateEventName(input.name);
      if (input.errorType) validateEventName(input.errorType);
      const eventAttributes: TelemetryAttributes = {
        "quiet.event.name": input.name,
        "quiet.operation.state": input.state,
      };
      if (input.correlationId) {
        eventAttributes["quiet.request.correlation_id"] = validateCorrelationId(
          input.correlationId,
        );
      }
      if (input.errorType) eventAttributes["error.type"] = input.errorType;
      const attributes = safeAttributes(eventAttributes);
      const metricEventAttributes: TelemetryAttributes = {
        "quiet.event.name": input.name,
        "quiet.operation.state": input.state,
      };
      if (input.errorType) metricEventAttributes["error.type"] = input.errorType;
      eventCount.add(1, safeAttributes(metricEventAttributes));
      logger.emit({
        attributes,
        body: input.name,
        eventName: input.name,
        ...eventSeverity[input.state],
      });
    },
    recordHttpRequest(input) {
      if (!allowedRoutes.has(input.route)) {
        throw new TypeError("HTTP route is not in the telemetry allowlist.");
      }
      if (!Number.isInteger(input.statusCode) || input.statusCode < 100 || input.statusCode > 599) {
        throw new TypeError("HTTP status code is invalid.");
      }
      if (!Number.isFinite(input.durationMilliseconds) || input.durationMilliseconds < 0) {
        throw new TypeError("HTTP duration is invalid.");
      }
      if (input.errorType) validateEventName(input.errorType);
      const state = input.statusCode >= 400 ? "failed" : "succeeded";
      const attributes = safeAttributes({
        "http.request.method": validateMethod(input.method),
        "http.response.status_code": input.statusCode,
        "http.route": input.route,
        "quiet.event.name": "http.request.completed",
        "quiet.operation.state": state,
        "quiet.request.correlation_id": validateCorrelationId(input.correlationId),
      });
      const metricAttributes = safeAttributes({
        "http.request.method": validateMethod(input.method),
        "http.response.status_code": input.statusCode,
        "http.route": input.route,
        "quiet.event.name": "http.request.completed",
        "quiet.operation.state": state,
      });
      requestCount.add(1, metricAttributes);
      requestDuration.record(input.durationMilliseconds, metricAttributes);
      const now = Date.now();
      const span = tracer.startSpan(`${input.method.toUpperCase()} ${input.route}`, {
        attributes,
        kind: SpanKind.SERVER,
        startTime: now - input.durationMilliseconds,
      });
      span.setStatus({
        code: input.statusCode >= 400 ? SpanStatusCode.ERROR : SpanStatusCode.OK,
      });
      span.end(now);
      if (input.statusCode >= 400) {
        logger.emit({
          attributes: safeAttributes({
            ...attributes,
            "error.type": input.errorType ?? `http.${Math.floor(input.statusCode / 100)}xx`,
          }),
          body: "http.request.failed",
          eventName: "http.request.failed",
          severityNumber: SeverityNumber.ERROR,
          severityText: "ERROR",
        });
      }
    },
    recordReplication(input) {
      if (!Number.isSafeInteger(input.bytes) || input.bytes < 0) {
        throw new TypeError("Replication byte count is invalid.");
      }
      if (!Number.isSafeInteger(input.records) || input.records < 0 || input.records > 2_000) {
        throw new TypeError("Replication record count is invalid.");
      }
      if (!Number.isFinite(input.durationMilliseconds) || input.durationMilliseconds < 0) {
        throw new TypeError("Replication duration is invalid.");
      }
      if (
        input.lagMilliseconds !== undefined &&
        (!Number.isFinite(input.lagMilliseconds) || input.lagMilliseconds < 0)
      ) {
        throw new TypeError("Replication lag is invalid.");
      }
      const attributes = safeAttributes({
        "quiet.replication.dataset": input.dataset,
        "quiet.replication.outcome": input.outcome,
      });
      replicationBatchCount.add(1, attributes);
      replicationBytes.record(input.bytes, attributes);
      replicationDuration.record(input.durationMilliseconds, attributes);
      if (input.lagMilliseconds !== undefined)
        replicationLag.record(input.lagMilliseconds, attributes);
      logger.emit({
        attributes,
        body: "replication.batch.completed",
        eventName: "replication.batch.completed",
        severityNumber:
          input.outcome === "failed" || input.outcome === "conflict"
            ? SeverityNumber.ERROR
            : SeverityNumber.INFO,
        severityText: input.outcome === "failed" || input.outcome === "conflict" ? "ERROR" : "INFO",
      });
    },
    async shutdown() {
      await Promise.all([
        traceProvider.shutdown(),
        loggerProvider.shutdown(),
        meterProvider.shutdown(),
      ]);
    },
  };
}

class OutcomeAwareSampler implements Sampler {
  readonly #successfulSampler: TraceIdRatioBasedSampler;

  constructor(ratio: number) {
    this.#successfulSampler = new TraceIdRatioBasedSampler(ratio);
  }

  shouldSample(...parameters: Parameters<Sampler["shouldSample"]>) {
    const state = parameters[4]["quiet.operation.state"];
    if (state === "failed" || state === "denied") {
      return { decision: SamplingDecision.RECORD_AND_SAMPLED };
    }
    return this.#successfulSampler.shouldSample(parameters[0], parameters[1]);
  }

  toString() {
    return `OutcomeAwareSampler{successful=${this.#successfulSampler.toString()}}`;
  }
}

function safeAttributes(attributes: TelemetryAttributes): Attributes {
  return Object.fromEntries(Object.entries(assertSafeTelemetryAttributes(attributes)));
}

function validateCorrelationId(value: string) {
  if (!correlationIdPattern.test(value)) throw new TypeError("Correlation ID is invalid.");
  return value;
}

function validateEventName(value: string) {
  if (!eventNamePattern.test(value) || value.length > 64) {
    throw new TypeError("Telemetry event name is invalid.");
  }
}

function validateMethod(value: string) {
  const method = value.toUpperCase();
  if (!/^(?:DELETE|GET|HEAD|OPTIONS|PATCH|POST|PUT)$/u.test(method)) {
    throw new TypeError("HTTP method is invalid.");
  }
  return method;
}

function validateRoute(value: string) {
  if (!/^\/[a-z0-9*/{}._-]+(?:\/[a-z0-9*/{}._-]+)*$/u.test(value) || value.length > 96) {
    throw new TypeError("Telemetry route is invalid.");
  }
}

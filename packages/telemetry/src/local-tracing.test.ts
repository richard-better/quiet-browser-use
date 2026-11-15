import { describe, expect, test } from "bun:test";

import {
  createLocalTracing,
  currentLocalTraceparent,
  withLocalTraceparent,
} from "./local-tracing.js";

type OtlpSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: Array<{ key: string; value: Record<string, string | number | boolean> }>;
};

type OtlpBatch = {
  resourceSpans: Array<{
    resource: {
      attributes: Array<{ key: string; value: Record<string, string | number | boolean> }>;
    };
    scopeSpans: Array<{ spans: OtlpSpan[] }>;
  }>;
};

function flattenSpans(batches: OtlpBatch[]): OtlpSpan[] {
  return batches.flatMap((batch) =>
    batch.resourceSpans.flatMap((resourceSpan) =>
      resourceSpan.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans),
    ),
  );
}

function spanByName(spans: OtlpSpan[], name: string): OtlpSpan {
  const span = spans.find((candidate) => candidate.name === name);
  if (!span) throw new Error(`Expected exported span ${name}`);
  return span;
}

describe("local tracing", () => {
  test("disabled mode creates no exporter or collector request", () => {
    let requests = 0;
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests += 1;
        return new Response(null, { status: 200 });
      },
    });

    try {
      expect(createLocalTracing({ serviceName: "quiet-test" })).toBeUndefined();
      expect(requests).toBe(0);
    } finally {
      collector.stop(true);
    }
  });

  test("accepts only explicit HTTP loopback collector endpoints", () => {
    for (const endpoint of [
      "https://127.0.0.1:4318/v1/traces",
      "http://collector.example:4318/v1/traces",
      "http://127.0.0.1.example:4318/v1/traces",
      "http://127.0.0.1:4318/v1/traces?token=secret",
      "http://user:password@localhost:4318/v1/traces",
    ]) {
      expect(() => createLocalTracing({ serviceName: "quiet-test", endpoint })).toThrow(
        "Local trace endpoint",
      );
    }

    const localhost = createLocalTracing({
      serviceName: "quiet-test",
      endpoint: "http://localhost:4318",
    });
    const ipv4 = createLocalTracing({
      serviceName: "quiet-test",
      endpoint: "http://127.0.0.1:4318/v1/traces",
    });
    const ipv6 = createLocalTracing({
      serviceName: "quiet-test",
      endpoint: "http://[::1]:4318/v1/traces",
    });
    expect(localhost).toBeDefined();
    expect(ipv4).toBeDefined();
    expect(ipv6).toBeDefined();
    return Promise.all([localhost?.shutdown(), ipv4?.shutdown(), ipv6?.shutdown()]);
  });

  test(
    "shutdown resolves when the local collector is unavailable",
    async () => {
      const reservation = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return new Response(null, { status: 200 });
        },
      });
      const { port } = reservation;
      reservation.stop(true);

      const tracing = createLocalTracing({
        serviceName: "quiet-test",
        endpoint: `http://127.0.0.1:${port}`,
      });
      if (!tracing) throw new Error("Explicit local endpoint should enable tracing");

      const span = tracing.start("quiet.unavailable_collector");
      span.end();
      await expect(tracing.shutdown()).resolves.toBeUndefined();
    },
    { timeout: 8_000 },
  );

  test("exports concurrent spans with local parent context and ignores inherited OTLP settings", async () => {
    const batches: OtlpBatch[] = [];
    const authorizationHeaders: Array<string | null> = [];
    const traceHeaderValues: Array<string | null> = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/v1/traces") {
          return new Response(null, { status: 404 });
        }
        authorizationHeaders.push(request.headers.get("authorization"));
        traceHeaderValues.push(request.headers.get("x-inherited-trace-header"));
        // SAFETY: the integration test verifies this real collector payload's OTLP fields below.
        batches.push((await request.json()) as OtlpBatch);
        return new Response(null, { status: 200 });
      },
    });

    const envKeys = [
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "OTEL_EXPORTER_OTLP_HEADERS",
      "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
      "OTEL_RESOURCE_ATTRIBUTES",
      "OTEL_SERVICE_NAME",
    ];
    const previousEnvironment = new Map(envKeys.map((key) => [key, process.env[key]] as const));
    for (const [key, value] of [
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "http://remote.invalid:4318"],
      ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://other.invalid:4318/v1/traces"],
      ["OTEL_EXPORTER_OTLP_HEADERS", "authorization=Bearer-inherited-secret"],
      ["OTEL_EXPORTER_OTLP_TRACES_HEADERS", "x-inherited-trace-header=secret"],
      ["OTEL_RESOURCE_ATTRIBUTES", "quiet.inherited.secret=must-not-appear"],
      ["OTEL_SERVICE_NAME", "inherited-service-name"],
    ] as const) {
      process.env[key] = value;
    }

    let cleanupTracing: ReturnType<typeof createLocalTracing> = undefined;
    try {
      const tracing = createLocalTracing({
        serviceName: "quiet-local-test",
        endpoint: `http://127.0.0.1:${collector.port}`,
      });
      if (!tracing) throw new Error("Explicit local endpoint should enable tracing");
      cleanupTracing = tracing;
      expect(process.env.OTEL_EXPORTER_OTLP_HEADERS).toBe("authorization=Bearer-inherited-secret");
      process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer-changed-after-creation";
      process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS =
        "x-inherited-trace-header=changed-after-creation";
      process.env.OTEL_RESOURCE_ATTRIBUTES = "quiet.inherited.secret=changed-after-creation";

      let releaseBoth: () => void = () => undefined;
      const bothStarted = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      let started = 0;
      const waitForBoth = async () => {
        started += 1;
        if (started === 2) releaseBoth();
        await bothStarted;
      };

      const runA = tracing.start("quiet.agent.run", { "quiet.run.id": "run-a" });
      const runB = tracing.start("quiet.agent.run", { "quiet.run.id": "run-b" });
      const runTool = (run: typeof runA, name: string, count: number) =>
        run.with(async () => {
          expect(currentLocalTraceparent()).toBe(run.traceparent);
          await waitForBoth();
          const tool = tracing.start(name);
          expect(currentLocalTraceparent()).toBe(run.traceparent);
          await tool.with(async () => {
            expect(currentLocalTraceparent()).toBe(tool.traceparent);
            await Promise.resolve();
          });
          tool.attributes({ "gen_ai.usage.input_tokens": count });
          tool.end();
          run.end();
        });

      await Promise.all([runTool(runA, "quiet.tool.a", 3), runTool(runB, "quiet.tool.b", 5)]);

      await withLocalTraceparent(runA.traceparent, async () => {
        expect(currentLocalTraceparent()).toBe(runA.traceparent);
        const browserStage = tracing.start("browser.stage", { stage: "navigation" });
        await browserStage.with(async () => {
          expect(currentLocalTraceparent()).toBe(browserStage.traceparent);
          await Promise.resolve();
        });
        browserStage.end("cancelled");
      });

      await withLocalTraceparent("not-a-traceparent", async () => {
        expect(currentLocalTraceparent()).toBeUndefined();
        const independent = tracing.start("quiet.invalid-parent");
        independent.end();
      });

      await tracing.flush();
      const spans = flattenSpans(batches);
      const rootA = spans.find((span) =>
        span.attributes.some(
          (attribute) =>
            attribute.key === "quiet.run.id" && attribute.value.stringValue === "run-a",
        ),
      );
      const rootB = spans.find((span) =>
        span.attributes.some(
          (attribute) =>
            attribute.key === "quiet.run.id" && attribute.value.stringValue === "run-b",
        ),
      );
      if (!rootA || !rootB) throw new Error("Expected both run spans in collector output");

      const toolA = spanByName(spans, "quiet.tool.a");
      const toolB = spanByName(spans, "quiet.tool.b");
      const browserStage = spanByName(spans, "browser.stage");
      const independent = spanByName(spans, "quiet.invalid-parent");
      expect(toolA.traceId).toBe(rootA.traceId);
      expect(toolA.parentSpanId).toBe(rootA.spanId);
      expect(toolB.traceId).toBe(rootB.traceId);
      expect(toolB.parentSpanId).toBe(rootB.spanId);
      expect(browserStage.traceId).toBe(rootA.traceId);
      expect(browserStage.parentSpanId).toBe(rootA.spanId);
      expect(independent.parentSpanId).toBeUndefined();
      expect(browserStage.attributes).toContainEqual({
        key: "quiet.operation.outcome",
        value: { stringValue: "cancelled" },
      });
      expect(toolA.attributes).toContainEqual({
        key: "gen_ai.usage.input_tokens",
        value: { intValue: 3 },
      });
      expect(batches).toHaveLength(1);
      expect(authorizationHeaders).toEqual([null]);
      expect(traceHeaderValues).toEqual([null]);
      expect(JSON.stringify(batches)).not.toContain("must-not-appear");
      expect(JSON.stringify(batches)).not.toContain("inherited-service-name");
      expect(JSON.stringify(batches)).not.toContain("Bearer-inherited-secret");
      expect(JSON.stringify(batches)).not.toContain("changed-after-creation");
      const safeOnly = tracing.start("quiet.attribute_policy", {
        prompt: "must-be-dropped",
        "browser.check.outcome": "skipped",
        "browser.check.run_reason": "applied-state",
        "browser.error.kind": "browser_disconnected",
      });
      safeOnly.end();
      await tracing.flush();
      expect(JSON.stringify(batches)).toContain("applied-state");
      expect(JSON.stringify(batches)).toContain("browser.check.outcome");
      expect(JSON.stringify(batches)).toContain("browser_disconnected");
      expect(JSON.stringify(batches)).not.toContain("must-be-dropped");
    } finally {
      await cleanupTracing?.shutdown();
      collector.stop(true);
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

import { describe, expect, test } from "bun:test";

import { axiomMetricExporterOptions, createAxiomTelemetry } from "./managed-telemetry";

const options = {
  allowedRoutes: ["/v1/health", "/api/auth/*"],
  environment: "test" as const,
  pseudonymizationKey: Buffer.alloc(32, 5).toString("base64"),
  region: "fra1",
  serviceName: "quiet-account-api",
  serviceVersion: "test-version",
  token: "test-only-token",
};

describe("managed OpenTelemetry boundary", () => {
  test("configures the public Axiom metric export boundary", () => {
    expect(
      axiomMetricExporterOptions("test-only-token", "https://axiom.invalid/v1/metrics"),
    ).toEqual({
      headers: {
        Authorization: "Bearer test-only-token",
        "X-Axiom-Metrics-Dataset": "quiet-production-metrics",
      },
      url: "https://axiom.invalid/v1/metrics",
    });
  });

  test("rejects a raw or unapproved route before it reaches an exporter", async () => {
    const telemetry = createAxiomTelemetry(options);
    expect(() =>
      telemetry.recordHttpRequest({
        correlationId: "018f9a51-6f5b-7c22-8ced-688c53a20879",
        durationMilliseconds: 12,
        method: "GET",
        route: "/v1/invitations/person@example.com",
        statusCode: 404,
      }),
    ).toThrow("HTTP route is not in the telemetry allowlist");
    await telemetry.shutdown();
  });

  test("rejects content-like event values before it reaches an exporter", async () => {
    const telemetry = createAxiomTelemetry(options);
    expect(() =>
      telemetry.recordEvent({
        errorType: "Bearer secret-value",
        name: "authentication.failed",
        state: "failed",
      }),
    ).toThrow("Telemetry event name is invalid");
    await telemetry.shutdown();
  });

  test("accepts the bounded dotted device-denial taxonomy", async () => {
    const telemetry = createAxiomTelemetry(options);
    for (const errorType of [
      "dpop.device.proof.replay",
      "dpop.device.record",
      "dpop.device.store",
    ]) {
      expect(() =>
        telemetry.recordEvent({
          errorType,
          name: "mobile.dpop.denied",
          state: "denied",
        }),
      ).not.toThrow();
    }
    await telemetry.shutdown();
  });

  test("records bounded replication health without content attributes", async () => {
    const telemetry = createAxiomTelemetry(options);
    expect(() =>
      telemetry.recordReplication({
        bytes: 512,
        dataset: "delta",
        durationMilliseconds: 12,
        lagMilliseconds: 40,
        outcome: "succeeded",
        records: 3,
      }),
    ).not.toThrow();
    expect(() =>
      telemetry.recordReplication({
        bytes: 1,
        dataset: "delta",
        durationMilliseconds: 1,
        outcome: "succeeded",
        records: 2_001,
      }),
    ).toThrow("Replication record count is invalid");
    await telemetry.shutdown();
  });

  test("rejects content-like HTTP error classifications before export", async () => {
    const telemetry = createAxiomTelemetry(options);
    expect(() =>
      telemetry.recordHttpRequest({
        correlationId: "018f9a51-6f5b-7c22-8ced-688c53a20879",
        durationMilliseconds: 12,
        errorType: "person@example.com",
        method: "GET",
        route: "/v1/health",
        statusCode: 500,
      }),
    ).toThrow("Telemetry event name is invalid");
    await telemetry.shutdown();
  });

  test("rejects user-controlled correlation IDs", async () => {
    const telemetry = createAxiomTelemetry(options);
    expect(() =>
      telemetry.recordHttpRequest({
        correlationId: "person@example.com",
        durationMilliseconds: 12,
        method: "POST",
        route: "/api/auth/*",
        statusCode: 401,
      }),
    ).toThrow("Correlation ID is invalid");
    await telemetry.shutdown();
  });
});

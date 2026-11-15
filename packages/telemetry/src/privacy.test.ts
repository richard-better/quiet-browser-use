import { describe, expect, test } from "bun:test";

import {
  assertSafeTelemetryAttributes,
  TelemetryPrivacyError,
  TelemetryPseudonymizer,
} from "./privacy";

describe("managed telemetry privacy", () => {
  test("allows only bounded operational metadata", () => {
    expect(
      assertSafeTelemetryAttributes({
        "cloud.region": "europe-west3",
        "http.request.method": "POST",
        "http.response.status_code": 403,
        "quiet.event.name": "operator.elevation.denied",
        "quiet.replication.bytes": 128,
        "quiet.replication.dataset": "delta",
        "quiet.replication.outcome": "succeeded",
        "service.name": "quiet-account-api",
      }),
    ).toEqual({
      "cloud.region": "europe-west3",
      "http.request.method": "POST",
      "http.response.status_code": 403,
      "quiet.event.name": "operator.elevation.denied",
      "quiet.replication.bytes": 128,
      "quiet.replication.dataset": "delta",
      "quiet.replication.outcome": "succeeded",
      "service.name": "quiet-account-api",
    });
  });

  test.each([
    "authorization",
    "browser.contents",
    "cookie",
    "database_url",
    "email",
    "identity_token",
    "invitation.token",
    "personal_context",
    "prompt",
    "provider_credential",
    "response.body",
    "workspace.contents",
  ])("rejects forbidden attribute key %s", (key) => {
    expect(() => assertSafeTelemetryAttributes({ [key]: "redacted" })).toThrow(
      TelemetryPrivacyError,
    );
  });

  test.each([
    "Bearer eyJhbGciOiJIUzI1NiJ9.test",
    "postgresql://quiet:secret@example.invalid/quiet",
    "person@example.com",
    "-----BEGIN PRIVATE KEY-----",
  ])("rejects recognizable secret or identity value", (value) => {
    expect(() => assertSafeTelemetryAttributes({ "error.type": value })).toThrow(
      TelemetryPrivacyError,
    );
  });

  test("creates stable type-separated pseudonyms without exposing identifiers", () => {
    const pseudonymizer = new TelemetryPseudonymizer(Buffer.alloc(32, 4).toString("base64"));
    const account = pseudonymizer.pseudonymize("account", "better-auth-user-123");
    const repeated = pseudonymizer.pseudonymize("account", "better-auth-user-123");
    const instance = pseudonymizer.pseudonymize("instance", "better-auth-user-123");

    expect(account).toBe(repeated);
    expect(account).not.toBe(instance);
    expect(account).not.toContain("better-auth-user-123");
  });
});

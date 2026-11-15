import { createHmac } from "node:crypto";
import { z } from "zod";

const allowedTelemetryAttributeKeys = [
  "cloud.region",
  "deployment.environment",
  "error.type",
  "http.request.method",
  "http.response.status_code",
  "http.route",
  "quiet.account.pseudonym",
  "quiet.event.name",
  "quiet.instance.pseudonym",
  "quiet.operation.state",
  "quiet.replication.bytes",
  "quiet.replication.dataset",
  "quiet.replication.lag_ms",
  "quiet.replication.outcome",
  "quiet.replication.records",
  "quiet.request.correlation_id",
  "service.name",
  "service.version",
] as const;

export type TelemetryAttributeKey = (typeof allowedTelemetryAttributeKeys)[number];
export type TelemetryAttributeValue = boolean | number | string;
export type TelemetryAttributes = Partial<Record<TelemetryAttributeKey, TelemetryAttributeValue>>;

const allowedKeys = new Set<string>(allowedTelemetryAttributeKeys);
const telemetryAttributeKeySchema = z.enum(allowedTelemetryAttributeKeys);
const telemetryAttributeValueSchema = z.union([z.boolean(), z.number().finite(), z.string()]);
const forbiddenStringValue =
  /(bearer\s+[a-z0-9._~-]+|postgres(?:ql)?:\/\/|-----begin (?:[a-z ]+ )?private key-----|\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b)/iu;

export class TelemetryPrivacyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelemetryPrivacyError";
  }
}

export class TelemetryPseudonymizer {
  readonly #key: Buffer;

  constructor(keyBase64: string) {
    this.#key = Buffer.from(keyBase64, "base64");
    if (this.#key.byteLength !== 32) {
      throw new TelemetryPrivacyError("Telemetry pseudonymization key must be 32 bytes.");
    }
  }

  pseudonymize(kind: "account" | "instance", identifier: string) {
    if (!identifier || identifier.length > 512) {
      throw new TelemetryPrivacyError("Telemetry identifier is invalid.");
    }
    return createHmac("sha256", this.#key)
      .update(`quiet:${kind}:v1\n`)
      .update(identifier)
      .digest("base64url");
  }
}

export function assertSafeTelemetryAttributes(untrusted: Record<string, TelemetryAttributeValue>) {
  const safe: TelemetryAttributes = {};
  for (const [untrustedKey, untrustedValue] of Object.entries(untrusted)) {
    if (!allowedKeys.has(untrustedKey)) {
      throw new TelemetryPrivacyError(`Telemetry attribute key is not allowed: ${untrustedKey}.`);
    }
    const key = telemetryAttributeKeySchema.parse(untrustedKey);
    const value = telemetryAttributeValueSchema.parse(untrustedValue);
    const stringValue = z.string().safeParse(value);
    if (stringValue.success) {
      if (
        !stringValue.data ||
        stringValue.data.length > 128 ||
        forbiddenStringValue.test(stringValue.data)
      ) {
        throw new TelemetryPrivacyError(`Telemetry attribute value is not safe for ${key}.`);
      }
    }
    safe[key] = value;
  }
  return safe;
}

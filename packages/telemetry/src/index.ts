/**
 * Managed telemetry: content-free events, HTTP requests and replication batches exported to
 * Axiom, with pseudonymous identifiers and an attribute allowlist.
 */
export {
  createAxiomTelemetry,
  type AxiomTelemetryOptions,
  type ManagedTelemetry,
} from "./managed-telemetry";

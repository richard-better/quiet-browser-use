/**
 * SQLite files composed by the local installation, relative to InstallationState.root.
 * This is not a hosted storage registry. See installation-databases.md for constructors and custody boundaries.
 * Snapshot eligibility is an explicit allowlist, independent of whether a file is optional.
 */
type InstallationDatabase = {
  readonly relativePath: string;
  readonly presence: "required" | "optional" | "ephemeral";
  readonly snapshot: "included" | "excluded";
  readonly reason: string;
};

export const installationDatabases = {
  runtime: {
    runtime: {
      relativePath: "runtime/runtime.sqlite",
      presence: "required",
      snapshot: "included",
      reason: "Existing diagnostic snapshot of Runtime state and custody, not a portable restore.",
    },
    "replica-publications": {
      relativePath: "runtime/replica-publications.sqlite",
      presence: "optional",
      snapshot: "included",
      reason: "Existing diagnostic snapshot of the encrypted replica publication queue.",
    },
    notifications: {
      relativePath: "runtime/notifications.sqlite",
      presence: "optional",
      snapshot: "excluded",
      reason: "Delivery authority and pending notifications; not in the existing snapshot list.",
    },
    "live-activities": {
      relativePath: "runtime/live-activities.sqlite",
      presence: "optional",
      snapshot: "excluded",
      reason: "Activity tokens and pending delivery; not in the existing snapshot list.",
    },
  },
  "personal-data": {
    ledger: {
      relativePath: "personal-data/ledger.sqlite",
      presence: "required",
      snapshot: "included",
      reason: "Existing diagnostic snapshot of credential audit and grants, not vault secrets.",
    },
    "calendar-oauth": {
      relativePath: "personal-data/calendar/oauth.sqlite",
      presence: "required",
      snapshot: "included",
      reason: "Existing calendar OAuth snapshot eligibility is preserved.",
    },
    calendar: {
      relativePath: "personal-data/calendar/google-calendar.sqlite",
      presence: "optional",
      snapshot: "included",
      reason: "Existing diagnostic snapshot of the lazily opened Google calendar cache.",
    },
    vault: {
      relativePath: "personal-data/vault.sqlite",
      presence: "required",
      snapshot: "excluded",
      reason:
        "Contains credentials. Reading contents, copying or adding snapshots requires owner approval.",
    },
  },
  "device-gateway": {
    gateway: {
      relativePath: "device-gateway/gateway.sqlite",
      presence: "required",
      snapshot: "included",
      reason: "Existing diagnostic snapshot of owner and device authority.",
    },
    lock: {
      relativePath: "device-gateway/gateway.lock.sqlite",
      presence: "ephemeral",
      snapshot: "excluded",
      reason: "Process lifetime exclusive transaction, not portable owner authority.",
    },
  },
  replica: {
    replica: {
      relativePath: "replica/replica.sqlite",
      presence: "required",
      snapshot: "excluded",
      reason: "Encrypted replicas and signed grants have separate custody and recovery.",
    },
  },
} as const satisfies Record<string, Record<string, InstallationDatabase>>;

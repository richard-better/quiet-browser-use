import { z } from "zod";

/** The capability id used for the owner-controlled agent payments setting. */
export const QUIET_AGENT_PAYMENTS_SETTINGS_ID = "settings:agent-payments" as const;
/** The first provider adapter. The setting remains a provider id so adapters can be added later. */
export const QUIET_AGENT_PAYMENTS_DEFAULT_PROVIDER = "stripe-link" as const;

export const quietAgentPaymentsSettingsSchema = z
  .object({
    /** Payment tools are absent while this is false. Defaults to the safe state. */
    enabled: z.boolean().default(false),
    /** Provider adapter selected by the owner. */
    provider: z.string().trim().min(1).max(100).default(QUIET_AGENT_PAYMENTS_DEFAULT_PROVIDER),
  })
  .strict();

/** Runtime report consumed by settings UI; it never contains credentials or access tokens. */
export const quietAgentPaymentsAvailabilitySchema = z
  .object({
    enabled: z.boolean(),
    provider: z.string().min(1),
    configured: z.boolean(),
    available: z.boolean(),
    reason: z.string().min(1).optional(),
  })
  .strict();
export const QUIET_AGENT_PAYMENTS_AVAILABILITY_ID = "runtime:agent-payments" as const;

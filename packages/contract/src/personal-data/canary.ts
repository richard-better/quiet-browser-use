import { z } from "zod";

/**
 * The installation's canary values: a decoy API key and a decoy contact address, unique per
 * installation, that no legitimate flow ever reads or sends. Reaching the runtime only, never
 * a client; a client that could read this route could read the vault's real secrets too.
 */
export const canaryValuesSchema = z.object({
  apiKey: z.string().min(1).max(300),
  contact: z.string().min(1).max(300),
});
export type CanaryValues = z.infer<typeof canaryValuesSchema>;

/** A canary hit the egress proxy refused; the value itself never appears here. */
export const canaryAlertSchema = z
  .object({
    id: z.number().int().nonnegative(),
    at: z.number().int().nonnegative(),
    principal: z.string().max(200).nullable(),
    host: z.string().max(300),
  })
  .strict();
export type CanaryAlert = z.infer<typeof canaryAlertSchema>;

export const canaryAlertsSchema = z.object({ alerts: z.array(canaryAlertSchema).max(200) });

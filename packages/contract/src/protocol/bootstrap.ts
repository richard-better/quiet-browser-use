import { z } from "zod";
import { identifierSchema } from "../shared/fields";

/**
 * The narrow host-to-installation bootstrap surface. A host controller can create and inspect only the
 * deterministic onboarding conversation; it must not receive the general runtime session token.
 */
export const quietInstallationBootstrapRequestSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("find"),
      source: identifierSchema,
    })
    .strict(),
  z
    .object({
      inference: z
        .object({
          modelId: identifierSchema,
          providerId: identifierSchema,
          reasoningEffort: identifierSchema,
        })
        .strict(),
      operation: z.literal("create"),
      repositoryPath: z.string().min(1).max(4_096),
      source: identifierSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal("inspect"),
      threadId: identifierSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal("submit"),
      threadId: identifierSchema,
      trigger: z.string().min(1).max(1_000),
    })
    .strict(),
  /** Adopts the owner's setup-time model when the owner has not chosen one in the product. */
  z
    .object({
      inference: z
        .object({
          modelId: identifierSchema,
          providerId: identifierSchema,
          reasoningEffort: identifierSchema,
        })
        .strict(),
      operation: z.literal("configure"),
    })
    .strict(),
]);
export const quietInstallationBootstrapResponseSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("find"),
      threadId: identifierSchema.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("create"),
      threadId: identifierSchema,
    })
    .strict(),
  z
    .object({
      available: z.boolean(),
      operation: z.literal("inspect"),
      processing: z.boolean(),
      threadId: identifierSchema,
      triggerPresent: z.boolean(),
      visibleAssistantMessagePresent: z.boolean(),
    })
    .strict(),
  z.object({ operation: z.literal("submit"), accepted: z.literal(true) }).strict(),
  z.object({ applied: z.boolean(), operation: z.literal("configure") }).strict(),
]);
export type QuietInstallationBootstrapRequest = z.infer<
  typeof quietInstallationBootstrapRequestSchema
>;
export type QuietInstallationBootstrapResponse = z.infer<
  typeof quietInstallationBootstrapResponseSchema
>;

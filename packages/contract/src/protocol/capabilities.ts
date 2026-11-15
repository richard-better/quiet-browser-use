import { z } from "zod";
import { quietModelInjectionResistanceSchema } from "../conversation/approvals";
import { identifierSchema, timestampSchema } from "../shared/fields";

export function skillCommandName(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/gu, "-")
    .replace(/[^a-z0-9-]/gu, "")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
}
/** Client commands retain precedence over skill names and aliases on every surface. */
export const RESERVED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "help",
  "yolo",
  "clear",
  "model",
  "reasoning",
  "new",
  "stop",
  "title",
  "skills",
  "skill",
  "compress",
  "compact",
  "retry",
  "undo",
  "branch",
  "fork",
  "steer",
  "status",
  "goal",
  "btw",
  "background",
  "bg",
  "workspace",
  "profile",
  "personality",
  "terminal",
  "theme",
  "voice",
]);
export const quietSkillAliasesSchema = z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/u));
const legacyRegistrySkillSchema = z.looseObject({
  source: z.literal("registry"),
  autoEnable: z.unknown().optional(),
});
export const quietSkillSchema = z.preprocess(
  (value) => {
    const legacy = legacyRegistrySkillSchema.safeParse(value);
    return legacy.success
      ? {
          ...legacy.data,
          source: "shared",
          autoEnable: legacy.data.autoEnable === undefined ? false : legacy.data.autoEnable,
        }
      : value;
  },
  z.object({
    name: z.string().trim().min(1).max(200),
    aliases: quietSkillAliasesSchema.optional(),
    unavailableReason: z.string().optional(),
    description: z.string().max(2_000).optional(),
    instructions: z.string().min(1),
    enabled: z.boolean(),
    autoEnable: z.boolean().optional(),
    source: z.enum(["user", "shared", "runtime"]).optional(),
    sourcePath: z.string().min(1).optional(),
    files: z.record(z.string(), z.string()).optional(),
    conditions: z
      .object({
        requiresTools: z.array(z.string().min(1)).optional(),
        fallbackForTools: z.array(z.string().min(1)).optional(),
      })
      .optional(),
  }),
);
export const quietSkillNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u);
export const quietSkillActionSchema = z.enum([
  "create",
  "patch",
  "delete",
  "write_file",
  "remove_file",
]);
export const quietSkillOperationSchema = z.object({
  name: quietSkillNameSchema,
  action: quietSkillActionSchema,
  content: z.string().max(100_000).optional(),
  category: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u)
    .optional(),
  old_string: z.string().optional(),
  new_string: z.string().optional(),
  replace_all: z.boolean().optional(),
  file_path: z.string().max(1_000).optional(),
  file_content: z.string().max(100_000).optional(),
});
export const quietSkillManageResultSchema = z.object({
  success: z.literal(true),
  operationsApplied: z.number().int().nonnegative(),
  results: z.array(
    z.object({
      action: quietSkillActionSchema,
      name: quietSkillNameSchema,
      filePath: z.string().optional(),
      message: z.string(),
    }),
  ),
});
export const quietSignalBindingSchema = z.object({
  signal: identifierSchema,
  threadId: identifierSchema,
  prompt: z.string().min(1),
  enabled: z.boolean(),
});
export const quietModelSchema = z.object({
  id: identifierSchema,
  provider: identifierSchema,
  name: z.string().min(1),
  reasoning: z.boolean(),
  supportedReasoning: z.array(z.string().min(1)).optional(),
  defaultReasoning: z.string().min(1).optional(),
  input: z.array(z.enum(["text", "image"])),
  isDefault: z.boolean().optional().default(false),
  /** Present while the owner's plan has no usage left for this model's provider. */
  usageLimit: z
    .object({ reached: z.literal(true), resetsAt: timestampSchema.nullable() })
    .optional(),
  /** Present while this model's provider refuses the owner's sign-in or key, in its words. */
  signInProblem: z.object({ message: z.string().min(1) }).optional(),
  /** How well this model is known to resist indirect prompt injection. */
  injectionResistance: quietModelInjectionResistanceSchema.optional(),
});
/** A model that draws images, which Settings offers for image generation only. */
export const quietImageModelSchema = z.object({
  id: identifierSchema,
  provider: identifierSchema,
  name: z.string().min(1),
});
export const quietArtifactSchema = z.object({
  name: z.string().min(1).max(1_000),
  mediaType: z.string().min(1).max(255),
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const quietCapabilityKindSchema = z.enum([
  "workspace",
  "skill",
  "artifact",
  "model",
  "image-model",
  "signal-binding",
  "settings",
]);
export const quietCapabilityStateFields = {
  id: identifierSchema,
  kind: quietCapabilityKindSchema,
  value: z.json(),
  updatedAt: timestampSchema,
};
export const quietCapabilityStateSchema = z.object(quietCapabilityStateFields);
export type QuietSkill = z.infer<typeof quietSkillSchema>;
export type QuietSkillOperation = z.infer<typeof quietSkillOperationSchema>;
export type QuietSkillManageResult = z.infer<typeof quietSkillManageResultSchema>;
export type QuietModel = z.infer<typeof quietModelSchema>;
export type QuietArtifact = z.infer<typeof quietArtifactSchema>;
export type QuietCapabilityState = z.infer<typeof quietCapabilityStateSchema>;

import { z } from "zod";
import { identifierSchema, timestampSchema } from "../shared/fields";
import type { QuietToolEffect } from "./tool-effects";

/*
 * Owner-written permission rules: the trust ladder (`.plans/2026-10-30-trust-ladder`). A rule is a
 * sentence the owner wrote in settings, on one of three rungs. The model reviewer reads it as the
 * owner's own words; code only narrows which rules could apply to an action by its effect.
 */

/** Top to bottom: more autonomy above, less below. "Quiet decides" is the gap between allow and ask. */
export const quietApprovalRuleRungSchema = z.enum(["allow", "ask", "hand-off"]);
export type QuietApprovalRuleRung = z.infer<typeof quietApprovalRuleRungSchema>;

/** What kinds of action a rule covers, as the owner confirmed them. */
export const quietApprovalRuleActionTypeSchema = z.enum([
  "messages",
  "accounts",
  "commands",
  "files",
  "web",
  "memories",
]);
export type QuietApprovalRuleActionType = z.infer<typeof quietApprovalRuleActionTypeSchema>;

/**
 * The effect classes each action type covers, wrapper effects included: an email can go out
 * through the browser or an integration (`mutate-remote`) or from a shell (`execute`).
 */
export const APPROVAL_RULE_ACTION_EFFECTS = {
  messages: ["communicate", "mutate-remote", "execute", "unknown"],
  accounts: ["communicate", "mutate-remote", "execute", "unknown"],
  commands: ["execute", "unknown"],
  files: ["local-write", "execute", "unknown"],
  web: ["fetch", "mutate-remote", "execute", "unknown"],
  memories: ["memory-write"],
} as const satisfies Record<QuietApprovalRuleActionType, readonly QuietToolEffect[]>;

/** How the owner sees each action type. */
export const APPROVAL_RULE_ACTION_LABELS = {
  messages: "Sending messages and emails",
  accounts: "Changing things in my accounts",
  commands: "Running commands, installing software",
  files: "Changing files",
  web: "Reading the web",
  memories: "Saving memories",
} as const satisfies Record<QuietApprovalRuleActionType, string>;

export const QUIET_APPROVAL_RULE_LIMIT = 50;
export const QUIET_APPROVAL_RULE_TEXT_LIMIT = 200;

const actionTypesSchema = z
  .array(quietApprovalRuleActionTypeSchema)
  .min(1)
  .max(quietApprovalRuleActionTypeSchema.options.length)
  .refine((types) => new Set(types).size === types.length, "Each action type is listed once.");

/** A rule as the owner's client sends it: the runtime assigns its revision and time. */
export const quietApprovalRuleInputSchema = z.strictObject({
  id: identifierSchema,
  text: z.string().trim().min(1).max(QUIET_APPROVAL_RULE_TEXT_LIMIT),
  rung: quietApprovalRuleRungSchema,
  actionTypes: actionTypesSchema,
});
export type QuietApprovalRuleInput = z.infer<typeof quietApprovalRuleInputSchema>;

/** A stored rule. `revision` grows each time its text, rung or action types change. */
export const quietApprovalRuleSchema = quietApprovalRuleInputSchema.extend({
  revision: z.number().int().positive(),
  updatedAt: timestampSchema,
});
export type QuietApprovalRule = z.infer<typeof quietApprovalRuleSchema>;

function uniqueIds<Rule extends { id: string }>(rules: readonly Rule[]) {
  return new Set(rules.map((rule) => rule.id)).size === rules.length;
}

export const quietApprovalRuleListSchema = z
  .array(quietApprovalRuleSchema)
  .max(QUIET_APPROVAL_RULE_LIMIT)
  .refine(uniqueIds, "Each rule id is used once.");
export const quietApprovalRuleInputListSchema = z
  .array(quietApprovalRuleInputSchema)
  .max(QUIET_APPROVAL_RULE_LIMIT)
  .refine(uniqueIds, "Each rule id is used once.");

/** The rule that decided a review, as the reviewer saw it. Separate from the hard-deny `rule`. */
export const quietApprovalOwnerRuleSchema = z.strictObject({
  id: identifierSchema,
  revision: z.number().int().positive(),
  rung: quietApprovalRuleRungSchema,
  text: z.string().min(1).max(QUIET_APPROVAL_RULE_TEXT_LIMIT),
});
export type QuietApprovalOwnerRule = z.infer<typeof quietApprovalOwnerRuleSchema>;

/** Whether a rule on this rung takes autonomy away: such rules are checked on every path. */
export function isDownwardRung(rung: QuietApprovalRuleRung) {
  return rung === "ask" || rung === "hand-off";
}

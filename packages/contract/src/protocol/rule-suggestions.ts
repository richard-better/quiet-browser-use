import { z } from "zod";
import {
  QUIET_APPROVAL_RULE_TEXT_LIMIT,
  quietApprovalRuleActionTypeSchema,
  quietApprovalRuleRungSchema,
} from "../conversation/approval-rules";
import { identifierSchema, timestampSchema } from "../shared/fields";

/**
 * A permission rule Quiet proposes from the owner's own approvals: they approved every email to
 * one address themselves, so a rule could let those through. Only the owner's device saves it,
 * after they confirm its words, through `approval-rules.save`.
 */
export const quietRuleSuggestionSchema = z.object({
  /** Names what the suggestion is about, such as `email:anna@example.com`; dismissed by it. */
  key: identifierSchema,
  /** The address the owner kept approving. */
  recipient: z.string().min(1).max(320),
  /** The rule's proposed words; the owner confirms or edits them before it is saved. */
  text: z.string().trim().min(1).max(QUIET_APPROVAL_RULE_TEXT_LIMIT),
  rung: quietApprovalRuleRungSchema,
  actionTypes: z.array(quietApprovalRuleActionTypeSchema).min(1),
  /** How many of those actions the owner approved in the window. */
  approvals: z.number().int().positive(),
  /** The first of those approvals. */
  since: timestampSchema,
});
export const QUIET_RULE_SUGGESTION_LIMIT = 20;
export const quietRuleSuggestionsStateSchema = z
  .array(quietRuleSuggestionSchema)
  .max(QUIET_RULE_SUGGESTION_LIMIT);

export type QuietRuleSuggestion = z.infer<typeof quietRuleSuggestionSchema>;

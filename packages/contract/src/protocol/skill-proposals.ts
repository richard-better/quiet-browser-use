import { z } from "zod";
import {
  quietSkillActionSchema,
  quietSkillNameSchema,
  quietSkillOperationSchema,
} from "./capabilities";
import { identifierSchema, timestampSchema } from "../shared/fields";
import { lenientEnum } from "../shared/lenient-enum";

/**
 * A change to one of the owner's skills that Quiet proposes from the owner's own corrections
 * (`.plans/2026-10-30-responsibility-ledger`, section 3). Quiet never writes it: only the owner's
 * `skill-proposal.apply` does, and only while the skill is as it was when proposed.
 */
export const quietSkillProposalStateSchema = z.enum(["proposed", "applied", "rejected", "stale"]);
/**
 * Where a correction came from: a dismissed idea's reason, an approval card the owner denied, an
 * owner message replying to Quiet, the reason the owner rejected an earlier proposal, or helpers
 * blocked again and again in one conversation, with what each reported.
 */
export const quietSkillProposalEvidenceKindSchema = z.enum([
  "idea",
  "denial",
  "message",
  "rejection",
  "helper",
  "learning",
]);
const evidenceFields = {
  kind: quietSkillProposalEvidenceKindSchema,
  /** What the owner said or did, or what the blocked helpers reported, shortened. */
  excerpt: z.string().trim().min(1).max(1_000),
  at: timestampSchema,
  /** The conversation the correction happened in, when it happened in one. */
  conversationKey: identifierSchema.optional(),
};
export const quietSkillProposalEvidenceSchema = z.object(evidenceFields);
export const QUIET_SKILL_PROPOSAL_EVIDENCE_LIMIT = 20;
const proposalFields = {
  id: identifierSchema,
  /** The skill the operations change or create. */
  skill: quietSkillNameSchema,
  /** What would change and why, in a sentence or two. */
  summary: z.string().trim().min(1).max(500),
  evidence: z
    .array(quietSkillProposalEvidenceSchema)
    .min(1)
    .max(QUIET_SKILL_PROPOSAL_EVIDENCE_LIMIT),
  operations: z.array(quietSkillOperationSchema).min(1).max(20),
  /** The SHA-256 of the skill's SKILL.md when proposed; null when the proposal creates it. */
  baseline: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable(),
  state: quietSkillProposalStateSchema,
  /** The owner's reason for rejecting it, when they gave one. */
  rejectionReason: z.string().trim().min(1).max(2_000).optional(),
  /** Why it can no longer apply, such as the skill having changed since. */
  staleReason: z.string().trim().min(1).max(1_000).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
};
export const quietSkillProposalSchema = z.object(proposalFields);
export const QUIET_SKILL_PROPOSAL_LIMIT = 20;
export const quietSkillProposalsStateSchema = z
  .array(quietSkillProposalSchema)
  .max(QUIET_SKILL_PROPOSAL_LIMIT);
export const quietClientSkillProposalSchema = z.object({
  ...proposalFields,
  state: lenientEnum(quietSkillProposalStateSchema.options),
  evidence: z
    .array(
      z.object({
        ...evidenceFields,
        kind: lenientEnum(quietSkillProposalEvidenceKindSchema.options),
      }),
    )
    .max(QUIET_SKILL_PROPOSAL_EVIDENCE_LIMIT),
  operations: z
    .array(
      quietSkillOperationSchema.extend({ action: lenientEnum(quietSkillActionSchema.options) }),
    )
    .min(1)
    .max(20),
});

export type QuietSkillProposalEvidence = z.infer<typeof quietSkillProposalEvidenceSchema>;
export type QuietSkillProposal = z.infer<typeof quietSkillProposalSchema>;
export type QuietClientSkillProposal = z.infer<typeof quietClientSkillProposalSchema>;

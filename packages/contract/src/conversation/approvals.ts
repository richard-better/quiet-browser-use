import { z } from "zod";
import { egressGrantRequestSchema, grantEffectSchema } from "../personal-data/grants";
import { identifierSchema, timestampSchema } from "../shared/fields";
import { lenientEnum } from "../shared/lenient-enum";
import {
  quietApprovalOwnerRuleSchema,
  quietApprovalRuleListSchema,
  quietApprovalRuleRungSchema,
} from "./approval-rules";

/** Smart asks the reviewer (Stupid is smart with escalation "ask"); Yolo runs everything. */
export const quietApprovalModeSchema = z.enum(["smart", "yolo"]);
/** How smart mode behaves when the reviewer would need the owner: "notify" (Smart, the default) denies and tells the owner afterwards, "ask" (Stupid) waits for the owner. */
export const quietApprovalEscalationSchema = z.enum(["ask", "notify"]);
export type QuietApprovalEscalation = z.infer<typeof quietApprovalEscalationSchema>;
/** Sane bounds for owner-configured approval windows: long enough to be useful, short enough to bound a stuck run. */
const MIN_APPROVAL_WINDOW_MS = 5 * 60_000;
const MAX_APPROVAL_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** How long an interactive (owner-present) approval waits before it expires. */
export const DEFAULT_APPROVAL_WINDOW_MS = 24 * 60 * 60_000;
/** How long an unattended (scheduled, background or signal) approval waits before it expires. */
export const DEFAULT_UNATTENDED_APPROVAL_WINDOW_MS = 60 * 60_000;
/** The longest task an approval may name as the one its action serves. */
export const APPROVAL_INTENT_MAX_CHARS = 500;
/**
 * How well a model is known to resist indirect prompt injection, from published red-team
 * results (see `packages/runtime/src/models/tiers.ts`). A model nobody has measured is "weak".
 */
export const modelInjectionResistanceTierSchema = z.enum(["strong", "moderate", "weak"]);
export const quietModelInjectionResistanceSchema = z
  .object({
    tier: modelInjectionResistanceTierSchema,
    sourceName: z.string().min(1).optional(),
    sourceUrl: z.string().min(1).optional(),
    date: z.string().min(1).optional(),
  })
  .strict();
/**
 * The reviewer id that means "TypeSafe's Jev" wherever a reviewer model is configured, rather
 * than a catalog model. Matches `JEV_MODEL` in `packages/runtime/src/approval/review/band.ts` and
 * `packages/browser/evals/browser-loop/loop.ts`, kept as its own constant here so client and settings code
 * can name it without depending on the runtime.
 */
export const QUIET_JEV_REVIEWER_ID = "jev-latest";
/**
 * The reviewer id that means Cloudflare's Clef (`@cf/cloudflare/clef`), the decision model Workers
 * AI serves through a Cloudflare install's own binding. It answers the same questions as Jev and
 * needs no key, only an install with the binding.
 */
export const QUIET_CLEF_REVIEWER_ID = "clef";
export const quietApprovalPolicySettingsSchema = z
  .object({
    mode: quietApprovalModeSchema,
    /**
     * The reviewer smart mode tries first: a catalog model id, {@link QUIET_JEV_REVIEWER_ID} or
     * {@link QUIET_CLEF_REVIEWER_ID}.
     * Unset means the runtime's own default.
     */
    primaryReviewerModel: z.string().min(1).optional(),
    /**
     * The reviewer smart mode tries when the primary is unset, unavailable, or - for Jev and
     * Clef - answered without confidence. Same value space as `primaryReviewerModel`.
     */
    fallbackReviewerModel: z.string().min(1).optional(),
    escalation: quietApprovalEscalationSchema.optional(),
    /**
     * Offer browser helpers, whose steps TypeSafe's Jev checks, when the owner has stored a
     * TypeSafe key. Separate from choosing Jev as a reviewer above. Off by default.
     */
    useJevBrowser: z.boolean().optional(),
    /** Overrides {@link DEFAULT_APPROVAL_WINDOW_MS} for interactive approvals. */
    approvalWindowMs: z
      .number()
      .int()
      .min(MIN_APPROVAL_WINDOW_MS)
      .max(MAX_APPROVAL_WINDOW_MS)
      .optional(),
    /** Overrides {@link DEFAULT_UNATTENDED_APPROVAL_WINDOW_MS} for scheduled, signal and background approvals. */
    unattendedApprovalWindowMs: z
      .number()
      .int()
      .min(MIN_APPROVAL_WINDOW_MS)
      .max(MAX_APPROVAL_WINDOW_MS)
      .optional(),
    /**
     * The owner's permission rules, written only by the `approval-rules.save` command. A
     * `capability.put` of this policy keeps the stored rules and ignores any in its value.
     */
    rules: quietApprovalRuleListSchema.optional(),
    /** Grows with every rules save, so a cached review never outlives a rule edit. */
    rulesRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
/** The policy fields a client edits: everything but the rules, which have their own command. */
export const quietApprovalPolicyPreferencesSchema = quietApprovalPolicySettingsSchema.omit({
  rules: true,
  rulesRevision: true,
});
/** The runtime-owned capability that reports the effective smart reviewer to clients. */
export const QUIET_APPROVAL_REVIEWER_CAPABILITY_ID = "runtime:approval-reviewer" as const;
/**
 * The reviewer smart mode will use: the owner's override when set, else the runtime default.
 * `available` says whether that model is in the catalog; when it is not, or when there is no
 * model at all, smart mode asks the owner for every action that needs review.
 */
export const quietApprovalReviewerReportSchema = z
  .object({
    /** The reviewer model in `provider/id` form; absent when nothing is configured. */
    model: z.string().min(1).optional(),
    source: z.enum(["default", "override", "none"]),
    available: z.boolean(),
    /** The runtime's default, shown so the owner knows what clearing the override restores. */
    defaultModel: z.string().min(1).optional(),
    /** The reviewer model's injection-resistance tier, when a model is configured. */
    tier: modelInjectionResistanceTierSchema.optional(),
    /** Why `available` is false, when the model is in the catalog but its tier is too low. */
    reason: z.string().min(1).optional(),
  })
  .strict();
export const approvalStatusSchema = z.enum([
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
]);
/** Why the runtime, not the owner, ended a pending approval: currently only a restart. */
export const approvalCancelCauseSchema = z.enum(["restart"]);
export const approvalSourceSchema = z.enum([
  "owner",
  "read-only",
  "control-release",
  /** A write to the owner's memory or skills, which every mode applies without asking (#100). */
  "memory-policy",
  /** A write performed by the harness-fixed background memory reviewer (#101). */
  "memory-reviewer",
  "yolo",
  "smart-fallback",
  "smart-reviewer",
  "turn-restriction",
  "provenance-policy",
  "grant",
  "expiry",
  /** Smart's deterministic fast path for reversible workspace writes and commands (#110). */
  "fast-path",
  /** The reviewer's narrow check of the owner's Always ask and Hand off rules, on a path that skips review. */
  "rule-check",
  "login-access",
]);
/** How much an action can cost the owner if it is wrong: from reversibility, blast radius and argument provenance. */
export const approvalRiskTierSchema = z.enum(["low", "moderate", "high", "critical"]);
/** What the tier asks of the owner: nothing, a decision, or a typed confirmation. */
export const approvalDispositionSchema = z.enum(["auto", "ask", "confirm", "notify"]);
/** The word the owner types to approve a critical-tier action. */
export const APPROVAL_CONFIRMATION_WORD = "allow";
/** An approval that expired unanswered: what the owner would have needed to decide, and when. */
export const quietNeededOwnerSchema = z.object({
  approvalId: identifierSchema,
  title: z.string().min(1),
  expiredAt: timestampSchema,
});
/** Why an independent review failed rather than judged the action. */
export const approvalReviewFallbackCauseSchema = z.enum([
  "no-reviewer-model",
  "model-unavailable",
  "no-authority",
  "context-too-large",
  "timeout",
  "aborted",
  "provider-error",
  "malformed-response",
  "reviewer-unsure",
  "invalid-result",
  "engine-unavailable",
  "reviewer-tier-too-weak",
]);
/** A condition the provenance policy noticed about an action; the reviewer weighs it, the owner sees it. */
export const quietApprovalProvenanceSignalIdSchema = z.enum([
  "external-derived-argument",
  "low-integrity-thread",
  "unknown-recipient",
  "unknown-link-host",
  "untrusted-url",
  "reviewer-directed-text",
]);
export type QuietApprovalProvenanceSignalId = z.infer<typeof quietApprovalProvenanceSignalIdSchema>;
const approvalPolicyRecordSchema = z.object({
  version: z.literal(1),
  /** The mode in force when the approval was decided; older records may name the removed manual mode. */
  mode: z.enum(["manual", ...quietApprovalModeSchema.options]),
  actionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  source: approvalSourceSchema,
  reviewerModel: z.string().min(1).optional(),
  /** The escalation the review ran under, which is `ask` while the owner is in the run. */
  escalation: quietApprovalEscalationSchema.optional(),
  /** The owner's escalation setting, when the review ran under another escalation than it. */
  escalationSetting: quietApprovalEscalationSchema.optional(),
  reviewerDecision: z.enum(["approve", "ask-user", "deny"]).optional(),
  reason: z.string(),
  ownerRequested: z.boolean(),
  execution: z.enum(["available", "consumed", "revoked"]).optional(),
  /** The deterministic rule that denied the action ahead of the mode and the reviewer. */
  rule: z.string().min(1).max(100).optional(),
  /** The owner's own permission rule that decided the action, when one did. */
  ownerRule: quietApprovalOwnerRuleSchema.optional(),
  /** The provenance signals that fired; they inform the reviewer and the owner, not the decision. */
  signals: z.array(quietApprovalProvenanceSignalIdSchema).optional(),
  /** What each of those signals noticed, in words, such as the recipient never written to. */
  signalReasons: z
    .array(z.object({ id: z.string().min(1).max(100), reason: z.string().max(2_000) }))
    .optional(),
  /** The owner grant that covered the action, when one did. */
  grant: z
    .object({ id: z.string().min(1), kind: z.enum(["egress", "recipient", "intent"]) })
    .optional(),
  tier: approvalRiskTierSchema.optional(),
  disposition: approvalDispositionSchema.optional(),
  /** The prior approval whose smart-reviewer decision this one reused instead of reviewing again. */
  reviewReuse: z.object({ approvalId: identifierSchema }).optional(),
});
/**
 * The policy record as a client reads it: a decision source this build predates reads as
 * "unknown" instead of failing the approval, as a card decided by a newer rule path would.
 */
export const quietClientApprovalPolicySchema = approvalPolicyRecordSchema.extend({
  source: lenientEnum(approvalSourceSchema.options),
  escalationSetting: lenientEnum(quietApprovalEscalationSchema.options).optional(),
  ownerRule: z
    .object({
      id: z.string(),
      revision: z.number(),
      rung: lenientEnum(quietApprovalRuleRungSchema.options),
      text: z.string(),
    })
    .optional(),
});
export const quietApprovalArgumentProvenanceSchema = z.object({
  name: z.enum(["recipient", "host", "path", "url", "argument"]),
  value: z.string(),
  provenance: z.enum(["owner", "external", "unknown"]),
  /** For a recipient, host or URL: whether the owner has written to or approved it before. */
  known: z.boolean().optional(),
});
export const quietApprovalFields = {
  id: identifierSchema,
  runId: identifierSchema,
  toolCallId: identifierSchema,
  title: z.string().min(1),
  detail: z.string(),
  status: approvalStatusSchema,
  createdAt: timestampSchema,
  resolvedAt: timestampSchema.optional(),
  /** When a pending approval expires and is denied automatically; absent on older rows. */
  expiresAt: timestampSchema.optional(),
  /** Why the runtime cancelled this approval; only present when `status` is `cancelled`. */
  cancelCause: approvalCancelCauseSchema.optional(),
  policy: approvalPolicyRecordSchema.optional(),
  /**
   * The network grant this approval asks for. The owner's client creates the grant through
   * the trusted service before approving; the runtime only reads it back.
   */
  grant: egressGrantRequestSchema.optional(),
  /** The task this action serves, as the agent stated it; the owner may approve the task by it. */
  intent: z.string().min(1).max(APPROVAL_INTENT_MAX_CHARS).optional(),
  /** The action's effect and targets, so a client can offer grants scoped to them. */
  action: z
    .object({
      toolName: z.string().min(1),
      effect: grantEffectSchema,
      recipients: z.array(z.string().min(1)).max(20),
      hosts: z.array(z.string().min(1)).max(20),
    })
    .optional(),
};
export const quietApprovalSchema = z
  .object(quietApprovalFields)
  .refine(
    (approval) => (approval.status === "cancelled") === (approval.cancelCause !== undefined),
    "Only a cancelled approval can carry a cancel cause.",
  );
/** What the smart reviewer received and answered for one approval, kept apart from the snapshot. */
export const quietApprovalReviewAttemptSchema = z.object({
  model: z.string(),
  outcome: z.enum(["decision", "escalated", "error"]),
  decision: z.enum(["approve", "ask-user", "deny"]).optional(),
  reason: z.string().max(2_000).optional(),
  cause: z.string().optional(),
  signals: z.json().optional(),
});
export const quietApprovalReviewSchema = z.object({
  approvalId: identifierSchema,
  runId: identifierSchema,
  threadId: identifierSchema,
  createdAt: timestampSchema,
  action: z.object({
    toolName: z.string().min(1).optional(),
    effect: z.string().min(1).optional(),
    title: z.string().min(1),
    detail: z.string(),
    /** The task the agent said this action serves, when it stated one. */
    intent: z.string().min(1).max(APPROVAL_INTENT_MAX_CHARS).optional(),
  }),
  policy: approvalPolicyRecordSchema.optional(),
  /** The owner grants consulted for this action: the one that covered it, and how many applied. */
  grants: z
    .object({
      matched: z
        .object({
          id: z.string().min(1),
          kind: z.enum(["egress", "recipient", "intent"]),
          summary: z.string(),
        })
        .nullable(),
      considered: z.number().int().nonnegative(),
    })
    .optional(),
  /** The provenance policy's view of the action, whether or not anything fired. */
  provenance: z
    .object({
      threadIntegrity: z.enum(["high", "low"]),
      arguments: z.array(quietApprovalArgumentProvenanceSchema),
      /** The deterministic rule that denied the action, or null. */
      rule: z.object({ id: z.string().min(1), reason: z.string() }).nullable(),
      /** The signals that fired, in the order the policy checks them. */
      signals: z
        .array(z.object({ id: quietApprovalProvenanceSignalIdSchema, reason: z.string() }))
        .default([]),
    })
    .optional(),
  /** Null when no reviewer ran, for example under yolo policy or for local reads. */
  reviewer: z
    .object({
      /** Absent when no reviewer model was configured. */
      model: z.string().min(1).optional(),
      /** The exact prompt the reviewer model received. */
      prompt: z.object({ system: z.string(), user: z.string() }),
      request: z.object({
        authoritativeInstructions: z.array(z.string()),
        untrustedContext: z.object({
          omittedMessages: z.number().int().nonnegative(),
          requestedTab: z.string().optional(),
          currentTabGrounding: z.enum(["not-applicable", "unavailable", "included"]),
          messages: z.array(
            z.object({
              id: z.string(),
              role: z.string(),
              kind: z.string().optional(),
              content: z.string(),
            }),
          ),
        }),
      }),
      /** The reviewer's own answer; null when it never answered. */
      result: z
        .object({
          decision: z.enum(["approve", "ask-user", "deny"]),
          reason: z.string(),
          model: z.string(),
          /** The id of the owner rule the reviewer cited, when it cited one it was sent. */
          ownerRule: z.string().min(1).max(512).optional(),
        })
        .nullable(),
      /** The owner rules the reviewer was sent, as it read them. */
      ownerRules: z.array(quietApprovalOwnerRuleSchema).optional(),
      /** Set when the reviewer was asked only whether an Always ask or Hand off rule matched. */
      ruleCheck: z.boolean().optional(),
      outcome: z.enum(["reviewer", "fallback"]),
      fallbackCause: approvalReviewFallbackCauseSchema.optional(),
      fallbackDetail: z.string().max(2_000).optional(),
      attempts: z.array(quietApprovalReviewAttemptSchema).optional(),
      startedAt: timestampSchema,
      latencyMs: z.number().int().nonnegative(),
    })
    .nullable(),
});
/** Additive outcome fields are tolerated; a missing outcome is a legacy receipt. */
export const approvalResponseOutcomeSchema = z.object({
  approvalId: z.string().min(1).max(512),
  status: z.enum(["approved", "denied", "cancelled"]),
  resolvedNow: z.boolean(),
});
export type QuietApproval = z.infer<typeof quietApprovalSchema>;
export type QuietApprovalReview = z.infer<typeof quietApprovalReviewSchema>;
export type QuietApprovalReviewFallbackCause = z.infer<typeof approvalReviewFallbackCauseSchema>;
export type QuietApprovalMode = z.infer<typeof quietApprovalModeSchema>;
export type QuietApprovalPolicySettings = z.infer<typeof quietApprovalPolicySettingsSchema>;
export type QuietApprovalPolicyPreferences = z.infer<typeof quietApprovalPolicyPreferencesSchema>;
export type QuietApprovalReviewerReport = z.infer<typeof quietApprovalReviewerReportSchema>;

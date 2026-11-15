import { z } from "zod";
import {
  quietApprovalSchema,
  quietApprovalFields,
  approvalStatusSchema,
  quietClientApprovalPolicySchema,
  approvalCancelCauseSchema,
} from "../conversation/approvals";
import { chatRefusedSendSchema } from "../conversation/conversation-view";
import { quietConnectOfferSchema } from "../conversation/connect-offers";
import { quietClientMessageCardsSchema } from "../conversation/message-cards";
import {
  quietRunSchema,
  quietRunFields,
  runStatusSchema,
  quietRunStopReasonSchema,
  quietRunDeliverySchema,
  quietModelCallSchema,
  quietModelCallPurposeSchema,
  quietRunCountsSchema,
  quietRunContextSchema,
} from "../conversation/runs";
import { quietThreadSummarySchema } from "../conversation/thread-summary";
import {
  quietThreadSchema,
  quietMessageSchema,
  quietMessageFields,
  quietMessageKindSchema,
  quietMessageOriginSchema,
  quietMessageActorSchema,
  quietMessageTriggerSchema,
  quietThreadFields,
  quietThreadSourceSchema,
  quietThreadVisibilitySchema,
  quietCompressionSourceSchema,
  quietClientThreadGoalSchema,
  quietInboxItemSchema,
  QUIET_INBOX_LIMIT,
  quietMessageDeliveredFields,
  quietThreadDeliveryModeSchema,
  quietThreadSenderKindSchema,
} from "../conversation/threads";
import {
  quietCapabilityStateSchema,
  quietCapabilityStateFields,
  quietCapabilityKindSchema,
} from "./capabilities";
import { quietAttachmentSchema } from "./files";
import { quietIdeaSchema } from "./ideas";
import {
  quietScheduleSchema,
  quietScheduleOccurrenceFields,
  quietScheduleOccurrenceStatusSchema,
  quietScheduleFields,
  quietScheduleEventTypeSchema,
  quietScheduleLastStatusSchema,
  quietScheduleDeliverySchema,
} from "./schedules";
import { quietNowStateSchema } from "./now";
import {
  quietResponsibilitiesStateSchema,
  type QuietClientResponsibility,
} from "./responsibilities";
import { quietRuleSuggestionsStateSchema } from "./rule-suggestions";
import { quietSkillProposalsStateSchema, type QuietClientSkillProposal } from "./skill-proposals";
import { quietTodosStateSchema, type QuietClientTodo } from "./todo";
import { quietContractFields } from "./version";
import { cursorSchema, identifierSchema, timestampSchema } from "../shared/fields";
import { lenientEnum } from "../shared/lenient-enum";

const quietSnapshotFields = {
  cursor: cursorSchema,
  threads: z.array(quietThreadSchema),
  messages: z.array(quietMessageSchema),
  runs: z.array(quietRunSchema),
  approvals: z.array(quietApprovalSchema),
  connectOffers: z.array(quietConnectOfferSchema).optional(),
  ideas: z.array(quietIdeaSchema).optional(),
  now: quietNowStateSchema.optional(),
  todos: quietTodosStateSchema.optional(),
  responsibilities: quietResponsibilitiesStateSchema.optional(),
  ruleSuggestions: quietRuleSuggestionsStateSchema.optional(),
  skillProposals: quietSkillProposalsStateSchema.optional(),
  attachments: z.array(quietAttachmentSchema),
  schedules: z.array(quietScheduleSchema),
  capabilities: z.array(quietCapabilityStateSchema),
};
export const quietSnapshotSchema = z.object(quietSnapshotFields);
export const quietEventTypeSchema = z.enum([
  "thread.upserted",
  "thread.deleted",
  "message.appended",
  "thread.rewritten",
  "run.upserted",
  "run.output.delta",
  "approval.upserted",
  "connect-offer.upserted",
  "idea.upserted",
  "idea.deleted",
  "now.changed",
  "todo.changed",
  "responsibility.changed",
  "rule-suggestion.changed",
  "skill-proposal.changed",
  "attachment.upserted",
  "attachment.deleted",
  "schedule.upserted",
  "schedule.deleted",
  "capability.upserted",
  "capability.deleted",
]);
export const quietSyncEventSchema = z.object({
  cursor: cursorSchema.positive(),
  type: lenientEnum(quietEventTypeSchema.options),
  aggregateId: identifierSchema,
  occurredAt: timestampSchema,
  data: z.json(),
});
// --- Client-tolerant snapshot schemas ----------------------------------------------------
//
export const quietClientApprovalSchema = z.object({
  ...quietApprovalFields,
  policy: quietClientApprovalPolicySchema.optional(),
  status: lenientEnum(approvalStatusSchema.options),
  cancelCause: lenientEnum(approvalCancelCauseSchema.options).optional(),
});
export type QuietClientApproval = z.infer<typeof quietClientApprovalSchema>;
export const quietClientRunSchema = z.object({
  ...quietRunFields,
  status: lenientEnum(runStatusSchema.options),
  stopReason: lenientEnum(quietRunStopReasonSchema.options).optional(),
  delivery: lenientEnum(quietRunDeliverySchema.options).optional(),
  modelCalls: z
    .array(
      quietModelCallSchema.extend({
        purpose: lenientEnum(quietModelCallPurposeSchema.options).optional(),
      }),
    )
    .optional(),
  counts: quietRunCountsSchema
    .extend({
      /** Keyed by cause; a client only lists them, so a cause it does not know still shows. */
      reviewerFallbacks: z.record(z.string(), z.number().int().positive()),
    })
    .optional(),
  /** Every fact is optional, so a client reads a run whose runtime reports fewer of them. */
  context: quietRunContextSchema.partial().optional(),
});
export type QuietClientRun = z.infer<typeof quietClientRunSchema>;
export const quietClientMessageSchema = z.object({
  ...quietMessageFields,
  kind: lenientEnum(quietMessageKindSchema.options).optional(),
  cards: quietClientMessageCardsSchema.optional(),
  delivered: z
    .object({
      ...quietMessageDeliveredFields,
      mode: lenientEnum(quietThreadDeliveryModeSchema.options),
      kind: lenientEnum(quietThreadSenderKindSchema.options),
    })
    .optional(),
  /** A refused send this thread holds for the owner's "Send to" action, and whether it was sent. */
  refusedSend: chatRefusedSendSchema.optional(),
  /** A message this thread sent to another thread, which the thread shows as a process line. */
  sentTo: z.object({ threadId: z.string().min(1), title: z.string() }).optional(),
});
export type QuietClientMessage = z.infer<typeof quietClientMessageSchema>;
/** Who a waiting message came from, so a client can tell the owner's from the runtime's own. */
const quietClientMessageOriginSchema = quietMessageOriginSchema.extend({
  actor: lenientEnum(quietMessageActorSchema.options),
  trigger: lenientEnum(quietMessageTriggerSchema.options),
});
export const quietClientThreadSchema = z.object({
  ...quietThreadFields,
  source: lenientEnum(quietThreadSourceSchema.options).optional(),
  visibility: lenientEnum(quietThreadVisibilitySchema.options).optional(),
  compressionSource: lenientEnum(quietCompressionSourceSchema.options).optional(),
  goal: quietClientThreadGoalSchema.optional(),
  /** Only what a client shows of a waiting message, so the runtime can extend the rest. */
  inbox: z
    .array(
      quietInboxItemSchema
        .pick({
          runId: true,
          messageId: true,
          content: true,
          attachments: true,
          steerInto: true,
          answering: true,
          createdAt: true,
        })
        .extend({ origin: quietClientMessageOriginSchema.optional() }),
    )
    .max(QUIET_INBOX_LIMIT)
    .optional(),
  /** Present on thread catalog records; a client that never opened the thread previews it from this. */
  activity: quietThreadSummarySchema.optional(),
});
export type QuietClientThread = z.infer<typeof quietClientThreadSchema>;
const quietClientScheduleOccurrenceSchema = z.object({
  ...quietScheduleOccurrenceFields,
  status: lenientEnum(quietScheduleOccurrenceStatusSchema.options),
});
export type QuietClientScheduleOccurrence = z.infer<typeof quietClientScheduleOccurrenceSchema>;
export const quietClientScheduleSchema = z.object({
  ...quietScheduleFields,
  lastStatus: lenientEnum(quietScheduleLastStatusSchema.options).optional(),
  delivery: lenientEnum(quietScheduleDeliverySchema.options).optional(),
  lastDelivery: lenientEnum(quietRunDeliverySchema.options).optional(),
  occurrences: z.array(quietClientScheduleOccurrenceSchema).max(50).optional(),
  // Read loosely, so an event a later runtime adds keeps the task readable.
  on: z
    .object({
      event: lenientEnum(quietScheduleEventTypeSchema.options),
      arguments: z.object({ url: z.string().optional() }).optional(),
    })
    .optional(),
});
export type QuietClientSchedule = z.infer<typeof quietClientScheduleSchema>;
export const quietClientCapabilityStateSchema = z.object({
  ...quietCapabilityStateFields,
  kind: lenientEnum(quietCapabilityKindSchema.options),
});
export type QuietClientCapabilityState = z.infer<typeof quietClientCapabilityStateSchema>;
export type QuietClientSnapshot = Omit<
  QuietSnapshot,
  | "threads"
  | "messages"
  | "runs"
  | "approvals"
  | "schedules"
  | "capabilities"
  | "todos"
  | "responsibilities"
  | "skillProposals"
> & {
  threads: QuietClientThread[];
  messages: QuietClientMessage[];
  runs: QuietClientRun[];
  approvals: QuietClientApproval[];
  schedules: QuietClientSchedule[];
  capabilities: QuietClientCapabilityState[];
  todos?: QuietClientTodo[];
  responsibilities?: QuietClientResponsibility[];
  skillProposals?: QuietClientSkillProposal[];
};
/** Bounded owner-wide state needed by clients outside a single conversation scope. */
export const quietReplicaOwnerStateSchema = z
  .object({
    datasetEpoch: z.string().min(1),
    ideas: z.array(quietIdeaSchema).max(2_000).optional(),
    now: quietNowStateSchema.optional(),
    todos: quietTodosStateSchema.optional(),
    responsibilities: quietResponsibilitiesStateSchema.optional(),
    /** Permission rules proposed from the owner's own approvals. */
    ruleSuggestions: quietRuleSuggestionsStateSchema.optional(),
    /** Skill changes proposed from the owner's corrections. */
    skillProposals: quietSkillProposalsStateSchema.optional(),
    capabilities: z.array(quietCapabilityStateSchema).max(2_000),
    schedules: z.array(quietScheduleSchema).max(2_000),
    /** Changes whenever the rest of the owner state does; send it back as `If-None-Match`. */
    version: z.string().min(1).max(128).optional(),
    /** Carried here because owner state is the first read every scoped client makes. */
    ...quietContractFields,
  })
  .strict();
/**
 * Owner state as a client reads it off the wire. Items stay raw so the client can skip one its
 * build cannot read, such as a schedule shape added later, and keep the rest.
 */
export const quietClientReplicaOwnerStateSchema = z.object({
  datasetEpoch: z.string().min(1),
  ideas: z.array(z.json()).max(2_000).optional(),
  now: z.json().optional(),
  todos: z.array(z.json()).max(2_000).optional(),
  responsibilities: z.array(z.json()).max(2_000).optional(),
  ruleSuggestions: z.array(z.json()).max(2_000).optional(),
  skillProposals: z.array(z.json()).max(2_000).optional(),
  capabilities: z.array(z.json()).max(2_000),
  schedules: z.array(z.json()).max(2_000),
  version: z.string().min(1).max(128).optional(),
  /** Absent from a runtime that predates contract versions; it serves every client. */
  contract: quietContractFields.contract.optional(),
  minimumClientContract: quietContractFields.minimumClientContract.optional(),
});
export type QuietSnapshot = z.infer<typeof quietSnapshotSchema>;
export type QuietSyncEvent = z.infer<typeof quietSyncEventSchema>;

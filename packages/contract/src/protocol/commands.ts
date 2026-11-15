import { z } from "zod";
import { quietApprovalModeSchema, quietApprovalEscalationSchema } from "../conversation/approvals";
import { quietApprovalRuleInputListSchema } from "../conversation/approval-rules";
import { quietAnsweringSchema } from "../conversation/asks";
import { quietConnectOfferOutcomeSchema } from "../conversation/connect-offers";
import { quietWhenBusySchema } from "../conversation/threads";
import { quietSkillOperationSchema, quietCapabilityStateSchema } from "./capabilities";
import { quietAttachmentSchema } from "./files";
import { quietScheduleSchema } from "./schedules";
import { quietNowActionFields, quietNowStateFields } from "./now";
import { quietTodoDescriptionSchema, quietTodoWhoSchema } from "./todo";
import { identifierSchema, cursorSchema } from "../shared/fields";
import { timeZoneSchema } from "../shared/time-zone";

const commandEnvelope = z.object({
  idempotencyKey: identifierSchema,
});

/** What a new conversation is created with: its title, workspace and the owner's choices. */
const newThreadFields = {
  approvalMode: quietApprovalModeSchema.optional(),
  approvalEscalation: quietApprovalEscalationSchema.optional(),
  title: z.string().max(1_000),
  workspace: z.string().min(1),
  model: z.string().min(1).optional(),
  reasoning: z.string().min(1).optional(),
};

export const quietCommandSchema = z.discriminatedUnion("type", [
  commandEnvelope.extend({
    type: z.literal("now.action"),
    ...quietNowActionFields,
  }),
  commandEnvelope.extend({
    type: z.literal("now.state"),
    ...quietNowStateFields,
  }),
  commandEnvelope.extend({
    type: z.literal("now.dismiss"),
    cardId: identifierSchema,
    revision: z.number().int().positive().safe(),
  }),
  commandEnvelope.extend({
    type: z.literal("now.heartbeat"),
    minutes: z.number().int().min(1).max(1_440),
  }),
  commandEnvelope.extend({ type: z.literal("repositorySync.syncNow") }),
  commandEnvelope.extend({
    type: z.literal("repositorySync.restoreFromRemote"),
  }),
  commandEnvelope.extend({
    type: z.literal("todo.create"),
    text: z.string().trim().min(1).max(1_000),
    who: quietTodoWhoSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("todo.set"),
    id: identifierSchema,
    done: z.boolean(),
  }),
  /** The owner edits a todo's text or notes. An empty description clears the notes. */
  commandEnvelope
    .extend({
      type: z.literal("todo.edit"),
      id: identifierSchema,
      text: z.string().trim().min(1).max(1_000).optional(),
      description: quietTodoDescriptionSchema.optional(),
    })
    .refine((command) => command.text !== undefined || command.description !== undefined, {
      message: "A todo edit changes its text or its description.",
    }),
  commandEnvelope.extend({
    type: z.literal("todo.delete"),
    id: identifierSchema,
  }),
  /** The owner says "Not now" to a proposed permission rule; it is not proposed again. */
  commandEnvelope.extend({
    type: z.literal("rule-suggestion.dismiss"),
    key: identifierSchema,
  }),
  /**
   * The owner applies a skill change Quiet proposed from their corrections. It is refused as
   * stale when the skill changed since the proposal.
   */
  commandEnvelope.extend({
    type: z.literal("skill-proposal.apply"),
    id: identifierSchema,
  }),
  /** The owner turns a proposed skill change down; their reason informs later proposals. */
  commandEnvelope.extend({
    type: z.literal("skill-proposal.reject"),
    id: identifierSchema,
    reason: z.string().trim().min(1).max(2_000).optional(),
  }),
  /** The owner stops Quiet keeping an outcome handled; the schedule doing the work stays. */
  commandEnvelope.extend({
    type: z.literal("responsibility.delete"),
    id: identifierSchema,
  }),
  /**
   * The owner taps "Send to <thread>" on a refused background send (thread-messages.md). The
   * tap is the approval: the message goes to the thread the run meant, once per entry.
   */
  commandEnvelope.extend({
    type: z.literal("thread.forward"),
    threadId: identifierSchema,
    entryId: z.number().int().positive().safe(),
  }),
  commandEnvelope.extend({
    type: z.literal("idea.accept"),
    ideaId: identifierSchema,
    threadId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("idea.dismiss"),
    ideaId: identifierSchema,
    reason: z.string().trim().min(1).max(2_000).optional(),
  }),
  commandEnvelope.extend({
    type: z.literal("mail-investigation.start"),
    threadId: identifierSchema,
    accountIds: z.array(identifierSchema).min(1).max(20).optional(),
  }),
  commandEnvelope.extend({
    type: z.literal("mail-investigation.cancel"),
    jobId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("mail-investigation.resume"),
    jobId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("thread.create"),
    threadId: identifierSchema,
    ...newThreadFields,
    source: z.enum(["human", "schedule", "signal"]).optional(),
    sourceId: identifierSchema.optional(),
  }),
  commandEnvelope
    .extend({
      type: z.literal("thread.prompt"),
      threadId: identifierSchema,
      messageId: identifierSchema,
      runId: identifierSchema,
      content: z.string(),
      attachments: z.array(identifierSchema).default([]),
      trigger: z.enum(["user", "signal"]).optional(),
      /** The sending device's time zone (#103). An unknown zone is dropped, never a failed send. */
      timeZone: timeZoneSchema.optional().catch(undefined),
      client: z.enum(["web", "ios"]).optional().catch(undefined),
      /**
       * What the message does when a run is working in the conversation: wait in its inbox and
       * start the next run ("follow-up", for scheduled work), join the working run as a steer
       * (the default for owner messages), or fail.
       */
      whenBusy: quietWhenBusySchema.optional(),
      /** The ask this message answers. */
      answering: quietAnsweringSchema.optional(),
      /** The conversation this message opens, which Quiet creates with it in one request. */
      create: z.object(newThreadFields).optional(),
    })
    .refine((command) => command.content.trim().length > 0 || command.attachments.length > 0, {
      message: "Enter a message or attach a file.",
      path: ["content"],
    }),
  commandEnvelope.extend({
    type: z.literal("thread.update"),
    approvalMode: quietApprovalModeSchema.nullable().optional(),
    approvalEscalation: quietApprovalEscalationSchema.nullable().optional(),
    threadId: identifierSchema,
    title: z.string().max(1_000).optional(),
    workspace: z.string().min(1).optional(),
    model: z.string().min(1).nullable().optional(),
    reasoning: z.string().min(1).nullable().optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    /** Draws the pinned thread's icon again. */
    regenerateIcon: z.literal(true).optional(),
  }),
  commandEnvelope.extend({
    type: z.literal("thread.feedback"),
    threadId: identifierSchema,
    feedbackId: identifierSchema,
    text: z.string().trim().min(1).max(10_000),
  }),
  commandEnvelope.extend({
    /**
     * The owner read a conversation up to and including one message. Outreach after it stays
     * unread, so an acknowledgement that races new outreach never hides it.
     */
    type: z.literal("thread.read"),
    threadId: identifierSchema,
    throughMessageId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("thread.delete"),
    threadId: identifierSchema,
  }),
  commandEnvelope
    .extend({
      type: z.literal("thread.branch"),
      threadId: identifierSchema,
      branchId: identifierSchema,
      title: z.string().min(1).max(1_000),
      /** Keep the conversation through this chat message, by its key in the chat. */
      throughMessage: z.string().min(1).max(500).optional(),
      source: z.enum(["human", "background", "side-question"]).optional(),
      sourceId: identifierSchema.optional(),
    })
    .strict(),
  commandEnvelope
    .extend({
      type: z.literal("thread.truncate"),
      threadId: identifierSchema,
      /** Take out this chat message, by its key in the chat, and everything after it. */
      fromMessage: z.string().min(1).max(500),
    })
    .strict(),
  commandEnvelope.extend({
    type: z.literal("thread.undo"),
    threadId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("thread.prepare-retry"),
    threadId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("thread.compress"),
    threadId: identifierSchema,
    focusTopic: z.string().trim().min(1).max(2_000).optional(),
  }),
  commandEnvelope.extend({
    type: z.literal("thread.goal"),
    threadId: identifierSchema,
    args: z.string().max(10_000),
  }),
  commandEnvelope.extend({
    type: z.literal("message.react"),
    threadId: identifierSchema,
    messageId: identifierSchema,
    emoji: z.string().min(1).max(64).nullable(),
    author: z.string().min(1).max(200).default("user"),
  }),
  commandEnvelope.extend({
    type: z.literal("run.cancel"),
    runId: identifierSchema,
    /** Immutable cancellation identity captured when the caller selected the run. */
    cancellationHandle: z.string().min(1).optional(),
    /** The conversation the run belongs to, which names it when the open conversation does not. */
    threadId: identifierSchema.optional(),
  }),
  /**
   * The owner takes back a message waiting in a conversation's inbox, named by the run it would
   * start. One already placed in the transcript can no longer be withdrawn.
   */
  /** The owner hands a task to background work that reports back into this conversation. */
  commandEnvelope.extend({
    type: z.literal("thread.background"),
    threadId: identifierSchema,
    title: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(20_000),
  }),
  commandEnvelope.extend({
    type: z.literal("thread.withdraw"),
    threadId: identifierSchema,
    runId: identifierSchema,
  }),
  /** The owner rewrites the text of a message waiting in the conversation's inbox, not yet taken. */
  commandEnvelope.extend({
    type: z.literal("thread.editWaiting"),
    threadId: identifierSchema,
    runId: identifierSchema,
    content: z.string().trim().min(1).max(20_000),
  }),
  /** The owner makes a message waiting in the conversation's inbox a steer of the run working now. */
  commandEnvelope.extend({
    type: z.literal("thread.steerWaiting"),
    threadId: identifierSchema,
    runId: identifierSchema,
  }),
  /**
   * The owner stops one of a conversation's helpers, whether it is working or waiting, with
   * the helpers it started. It lets go of its tabs; its parent sees it stopped.
   */
  commandEnvelope.extend({
    type: z.literal("helper.stop"),
    thread: identifierSchema,
  }),
  commandEnvelope
    .extend({
      type: z.literal("thread.steer"),
      threadId: identifierSchema,
      messageId: identifierSchema,
      runId: identifierSchema,
      content: z.string(),
      attachments: z.array(identifierSchema).optional(),
      /** The ask this message answers. */
      answering: quietAnsweringSchema.optional(),
    })
    .refine(
      (command) => command.content.trim().length > 0 || (command.attachments?.length ?? 0) > 0,
      {
        message: "Enter a message or attach a file.",
        path: ["content"],
      },
    ),
  commandEnvelope.extend({
    type: z.literal("approval.respond"),
    approvalId: identifierSchema,
    decision: z.enum(["approved", "denied"]),
    /** The typed word a critical-tier approval requires; ignored for denials. */
    confirmation: z.string().trim().max(50).optional(),
  }),
  commandEnvelope.extend({
    type: z.literal("connect-offer.respond"),
    offerId: identifierSchema,
    outcome: quietConnectOfferOutcomeSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("attachment.register"),
    attachment: quietAttachmentSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("schedule.put"),
    // The runtime records a schedule's authority itself; a command cannot supply one.
    schedule: quietScheduleSchema
      .omit({ updatedAt: true, authority: true })
      .refine(
        (schedule) => (schedule.rrule === undefined) !== (schedule.on === undefined),
        "A schedule runs on either a recurrence or an event.",
      ),
    /** The saving device's time zone, which a rule without DTSTART is pinned to (#103). */
    timeZone: timeZoneSchema.optional().catch(undefined),
    client: z.enum(["web", "ios"]).optional().catch(undefined),
  }),
  commandEnvelope.extend({
    type: z.literal("schedule.delete"),
    scheduleId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("schedule.run"),
    scheduleId: identifierSchema,
  }),
  commandEnvelope.extend({
    type: z.literal("skill.manage"),
    operations: z.array(quietSkillOperationSchema).min(1).max(20),
  }),
  commandEnvelope.extend({
    type: z.literal("signal.emit"),
    signal: identifierSchema,
    payload: z.json().optional(),
  }),
  commandEnvelope.extend({
    /**
     * The only way to change the owner's permission rules: replaces the whole list. The save is
     * refused when the stored rules moved past `expectedRevision`, so a stale screen cannot undo
     * an edit it never saw.
     */
    type: z.literal("approval-rules.save"),
    rules: quietApprovalRuleInputListSchema,
    expectedRevision: z.number().int().nonnegative(),
  }),
  commandEnvelope.extend({
    type: z.literal("capability.put"),
    capability: quietCapabilityStateSchema.omit({ updatedAt: true }),
  }),
  commandEnvelope.extend({
    type: z.literal("capability.delete"),
    capabilityId: identifierSchema,
  }),
]);
const quietCommandResultSchema = z.object({
  cursor: cursorSchema,
  value: z.json().optional(),
});
export type QuietCommand = z.infer<typeof quietCommandSchema>;
export type QuietCommandResult = z.infer<typeof quietCommandResultSchema>;

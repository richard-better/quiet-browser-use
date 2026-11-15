import { z } from "zod";
import { quietApprovalModeSchema, quietApprovalEscalationSchema } from "./approvals";
import { quietMessageCardSchema, QUIET_MESSAGE_CARD_LIMIT } from "./message-cards";
import { memoryUpdateSchema } from "./memory-update";
import { browserDetailsSchema } from "./browser-evidence";
import { quietClientEvidenceSchema, quietEvidenceSchema } from "../shared/evidence";
import { identifierSchema, timestampSchema } from "../shared/fields";
import { lenientEnum } from "../shared/lenient-enum";

export const autoArchiveSettingsSchema = z.object({ enabled: z.boolean() }).strict();
/** How Quiet draws a pinned thread's icon until the owner describes a style of their own. */
export const DEFAULT_PIN_ICON_STYLE =
  "One glossy, softly lit 3D object in the style of Apple's emoji, on one soft, low-saturation background colour that fills the whole square edge to edge: no gradient, no rainbow, no app tile, rounded square, circle, badge, frame or border. Keep the object itself in calm, natural colours, with no rainbow or iridescent surfaces. No check marks, ticks, badges or status symbols on or around the object. No text.";
export const PIN_ICON_STYLE_MAX_LENGTH = 500;
/** An owner composer message recorded as authority for work that runs outside its thread (#93). */
export const quietRecordedOwnerMessageSchema = z.object({
  id: identifierSchema,
  content: z.string().min(1).max(100_000),
  createdAt: timestampSchema,
});
export type QuietRecordedOwnerMessage = z.infer<typeof quietRecordedOwnerMessageSchema>;
export const recordedOwnerMessagesSchema = z.array(quietRecordedOwnerMessageSchema).max(20);
export const quietThreadVisibilitySchema = z.enum(["background", "chat"]);
export const quietThreadSourceSchema = z.enum([
  "human",
  "schedule",
  "signal",
  "background",
  "side-question",
  "memory-review",
  "helper",
  "repository-sync",
]);
/**
 * A harness-fixed restriction on what a thread's tools may do. "reader" is the only role today:
 * a runtime-constructed helper whose tool set is read-only (#61). Absent means no restriction.
 */
export const quietThreadRoleSchema = z.enum(["reader"]);
/**
 * How a report delivered into a thread from elsewhere, such as a schedule run's, reaches it:
 * `silent` adds it to the thread's context without starting a turn; `wake` also starts one.
 */
export const quietThreadDeliveryModeSchema = z.enum(["silent", "wake"]);
export type QuietThreadDeliveryMode = z.infer<typeof quietThreadDeliveryModeSchema>;
/** What kind of sender wrote a thread message: another thread's agent, or a background run. */
export const quietThreadSenderKindSchema = z.enum(["thread", "task", "schedule", "signal"]);
export type QuietThreadSenderKind = z.infer<typeof quietThreadSenderKindSchema>;
/** A report delivered into the thread: how it arrived and who sent it. */
export const quietMessageDeliveredFields = {
  mode: quietThreadDeliveryModeSchema,
  /** The sender as the owner names it, such as the schedule's name. */
  sender: z.string().min(1).max(1_000),
  kind: quietThreadSenderKindSchema,
  /** The sender's id: the thread, background task, schedule or signal that sent it. */
  id: identifierSchema,
  /** A wake into a pinned thread also shows as a row in Chats until the owner reads it. */
  sentToChats: z.literal(true).optional(),
};
/**
 * The outside event that started an event-triggered run, such as an email, and what it said. Its
 * kind is lenient on the wire like the other status-like fields; the runtime narrows it.
 */
export const quietThreadTriggerSchema = z.object({
  kind: lenientEnum(["email"]),
  from: z.string().max(1_000).optional(),
  subject: z.string().max(1_000).optional(),
});
/**
 * What started a thread Quiet started on its own: the schedule or signal run, the thread it
 * belongs to, and the outside event that triggered it, such as an email.
 */
export const quietThreadStartedFromSchema = z.object({
  kind: lenientEnum(["schedule", "signal"]),
  /** The schedule's or signal binding's id. */
  id: identifierSchema,
  /** The sender as the owner names it, such as "Email triage". */
  name: z.string().min(1).max(1_000),
  runId: identifierSchema,
  /** The thread the schedule or signal belongs to. */
  homeThreadId: identifierSchema,
  createdAt: timestampSchema,
  trigger: quietThreadTriggerSchema.optional(),
});
export type QuietThreadStartedFrom = z.infer<typeof quietThreadStartedFromSchema>;
/** A role's name: the file name of its definition, such as `research` for `roles/research.md`. */
export const quietRoleNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
/**
 * What a helper tells the thread that started it. `done` and `blocked` end the helper;
 * `needs_decision` and `needs_owner` keep it waiting for a message from its parent.
 */
export const quietHelperReportInputSchema = z
  .object({
    status: z.enum(["done", "blocked", "needs_decision", "needs_owner"]),
    answer: z.string().trim().min(1).max(20_000),
    evidence: z.array(z.string().trim().min(1).max(2_000)).max(20).optional(),
  })
  .strict();
/** The report as recorded: what the helper wrote, and the browser tab it left off in. */
export const quietHelperReportSchema = quietHelperReportInputSchema
  .extend({
    tab: z.string().min(1).max(200).optional(),
    url: z.string().max(2_000).optional(),
  })
  .strict();
/** Direct owner requirements and the delegated scope, retained across helper runs. */
export const quietHelperAssignmentSchema = z
  .object({
    ownerRequest: z.string().min(1),
    task: z.string().min(1).max(20_000),
  })
  .strict();
/**
 * The helper's model was refused for its provider's usage limit, so the runtime re-ran its
 * task on the model of the thread that started it.
 */
export const quietHelperModelFallbackSchema = z
  .object({
    /** The model it was started on, such as `google/gemini-3.8-flash`. */
    from: z.string().min(1).max(200),
    /** Its parent's model, which it carried on with. */
    to: z.string().min(1).max(200),
    /** Why, in the owner's words: the provider's usage-limit message. */
    reason: z.string().min(1).max(2_000),
    at: timestampSchema,
  })
  .strict();
export type QuietHelperModelFallback = z.infer<typeof quietHelperModelFallbackSchema>;
/** A helper's parent, assignment, lifecycle state, held tabs, and latest report. */
export const quietHelperSchema = z
  .object({
    parentRunId: identifierSchema,
    role: quietRoleNameSchema.optional(),
    /** Original direct owner request and the parent's narrower task, captured by the runtime. */
    assignment: quietHelperAssignmentSchema.optional(),
    /**
     * `public`: works only with public information, under a temporary browser identity. `owner`:
     * acts for the owner, with their data and signed-in browser.
     */
    access: z.enum(["public", "owner"]).optional(),
    depth: z.number().int().min(1).max(2),
    state: z.enum(["running", "waiting", "reported", "stopped"]),
    report: quietHelperReportSchema.optional(),
    reportedAt: timestampSchema.optional(),
    /** Where its parent asked it to start: a page to open, or a tab of the parent's to carry on in. */
    start: z
      .object({ url: z.url().max(2_000).optional(), tab: z.string().min(1).max(200).optional() })
      .strict()
      .optional(),
    /**
     * The browser tabs it holds, most recently used last. While it is running or waiting no other
     * thread may use them; once it reports or stops they are its parent's again.
     */
    tabs: z.array(z.string().min(1).max(200)).max(20).optional(),
    modelFallback: quietHelperModelFallbackSchema.optional(),
  })
  .strict();
export type QuietHelper = z.infer<typeof quietHelperSchema>;
export const quietThreadFeedbackSchema = z.object({
  id: identifierSchema,
  createdAt: timestampSchema,
  text: z.string().trim().min(1).max(10_000),
  messageId: identifierSchema.optional(),
  runId: identifierSchema.optional(),
});
export type QuietThreadFeedback = z.infer<typeof quietThreadFeedbackSchema>;
/** The longest conversation summary a thread keeps; clients reject a thread with a longer one. */
export const QUIET_COMPRESSION_SUMMARY_LIMIT = 20_000;
export const quietCompressionSourceSchema = z.enum(["owner", "engine"]);
export const quietMessageActorSchema = z.enum(["human", "quiet", "agent"]);
export const quietMessageTriggerSchema = z.enum([
  "composer",
  "schedule",
  "signal",
  "recovery",
  "internal",
]);
export const quietMessageOriginSchema = z.object({
  actor: quietMessageActorSchema,
  trigger: quietMessageTriggerSchema,
  triggerId: identifierSchema.optional(),
  label: z.string().max(1_000).optional(),
});
/**
 * Source class of a tool result: the owner, an owner-trusted store, or external content. A result
 * that mixes the owner's own items with other people's (a calendar with invites, a mail thread
 * with replies) lists the serialised items on each side instead.
 */
export const quietMessageProvenanceSchema = z.union([
  z.enum(["owner", "trusted-store", "external"]),
  z.strictObject({
    owner: z.array(z.string()).max(10_000),
    external: z.array(z.string()).max(10_000),
  }),
]);
/** What starts a run. */
export const runTriggerSchema = z.enum(["user", "agent", "schedule", "signal", "recovery"]);
/**
 * A message that arrived while its conversation was busy, waiting in the conversation's inbox. It
 * reaches the transcript only once placed: as the prompt of the next run when the conversation is
 * free, oldest first, or, with `steerInto`, as a steer into that run once the run can take one.
 */
export const quietInboxItemSchema = z.object({
  /** The run the item starts once placed as a prompt. */
  runId: identifierSchema,
  /** The transcript message the item becomes once placed. */
  messageId: identifierSchema,
  content: z.string().min(1),
  attachments: z.array(identifierSchema),
  trigger: runTriggerSchema,
  origin: quietMessageOriginSchema.optional(),
  provenance: quietMessageProvenanceSchema.optional(),
  /** The ask this item answers. The queue leaves an answer out: the answer shows as its ask. */
  answering: identifierSchema.optional(),
  /**
   * A steer this run could not take when it arrived. The run takes it once it can; if the run
   * ends first, the item starts the next run like any other.
   */
  steerInto: identifierSchema.optional(),
  createdAt: timestampSchema,
});
/** The most messages a conversation's inbox holds; a send past it is refused. */
export const QUIET_INBOX_LIMIT = 50;
/** What a message sent to a busy conversation does: wait for the run, steer it, or fail. */
export const quietWhenBusySchema = z.enum(["follow-up", "steer", "reject"]);
export const QUIET_GOAL_MAX_TURNS = 1_000;
/** The most turns a goal Quiet sets for itself may run before the owner has to resume it. */
export const QUIET_SELF_SET_GOAL_MAX_TURNS = 50;
/** Who set a thread goal: the owner with `/goal`, or Quiet with `goal_set`. */
export const quietGoalSetBySchema = z.enum(["owner", "quiet"]);
/** How far the work toward a goal is, as the agent last recorded it with `goal_update`. */
export const quietGoalProgressSchema = z.object({
  done: z.number().int().nonnegative().optional(),
  remaining: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  note: z.string().max(500).optional(),
  at: timestampSchema,
});
export type QuietGoalProgress = z.infer<typeof quietGoalProgressSchema>;
const quietThreadGoalFields = {
  text: z.string().min(1).max(10_000),
  status: z.enum(["active", "paused"]),
  updatedAt: timestampSchema,
  /** The turn budget: after `maxTurns` runs while active, the goal pauses itself. */
  maxTurns: z.number().int().positive().max(QUIET_GOAL_MAX_TURNS).optional(),
  /** Runs that finished while the goal was active, counted afresh when a resume renews the budget. */
  turnsUsed: z.number().int().nonnegative().optional(),
  /** Why Quiet paused the goal; absent when the owner paused it. */
  pausedReason: z.string().max(1_000).optional(),
  completedAt: timestampSchema.optional(),
  /** The agent's account of the outcome, given with `completedAt`. */
  summary: z.string().max(4_000).optional(),
  /** How Quiet will confirm the goal is met, as evidence someone can observe. */
  check: z.string().min(1).max(1_000).optional(),
  progress: quietGoalProgressSchema.optional(),
  /** What the agent observed against the check, given with `completedAt`. */
  evidence: z.array(quietEvidenceSchema).min(1).max(10).optional(),
  /** Absent on goals from before Quiet could set one, which the owner set. */
  setBy: quietGoalSetBySchema.optional(),
};
/**
 * A thread's standing goal, injected into every turn while it is active. The owner sets it with
 * `/goal`, or Quiet with `goal_set` for long work. The agent records its done-check and progress
 * with `goal_update` and marks it done with `goal_complete`, which pauses it and records
 * `completedAt`, its summary and its evidence; `status` stays the two values every client reads.
 */
export const quietThreadGoalSchema = z.object(quietThreadGoalFields);
/** A goal as a client reads it, so a runtime can add who sets goals and what evidence links to. */
export const quietClientThreadGoalSchema = z.object({
  ...quietThreadGoalFields,
  setBy: lenientEnum(quietGoalSetBySchema.options).optional(),
  evidence: z.array(quietClientEvidenceSchema).max(10).optional(),
});
/** How a goal's recorded progress reads, such as "88 of 300 done"; undefined without counts. */
export function goalProgressText(progress: QuietGoalProgress | undefined) {
  if (!progress) return undefined;
  const { done, remaining, total } = progress;
  const parts: string[] = [];
  if (total !== undefined) parts.push(`${done ?? 0} of ${total} done`);
  else if (done !== undefined) parts.push(`${done} done`);
  if (remaining !== undefined && (total === undefined || done === undefined))
    parts.push(`${remaining} remaining`);
  return parts.join(", ") || undefined;
}
export type QuietThreadGoal = z.infer<typeof quietThreadGoalSchema>;
export const quietThreadFields = {
  id: identifierSchema,
  title: z.string().max(1_000),
  workspace: z.string().min(1),
  model: z.string().min(1).optional(),
  reasoning: z.string().min(1).optional(),
  approvalMode: quietApprovalModeSchema.optional(),
  approvalEscalation: quietApprovalEscalationSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  archived: z.boolean(),
  pinned: z.boolean(),
  /** The file path of the icon Quiet drew for the pinned thread. */
  iconRef: z.string().min(1).optional(),
  source: quietThreadSourceSchema.optional(),
  sourceId: identifierSchema.optional(),
  role: quietThreadRoleSchema.optional(),
  /** Set on a helper: a thread started by another thread's `thread_start`. */
  helper: quietHelperSchema.optional(),
  /**
   * A background task's authority (#93): the owner's composer messages copied from the conversation
   * that started it, and the intent summary the reviewer approved against them.
   */
  authority: z
    .object({
      ownerMessages: recordedOwnerMessagesSchema,
      intent: z
        .object({ text: z.string().min(1).max(1_000), approvedAt: timestampSchema })
        .optional(),
    })
    .optional(),
  feedback: z.array(quietThreadFeedbackSchema).optional(),
  titleSource: z.enum(["placeholder", "generated", "user"]).optional(),
  /** Stands for the transcript up to and including `compressionAnchorMessageId` in model context. */
  compressionSummary: z.string().max(QUIET_COMPRESSION_SUMMARY_LIMIT).optional(),
  compressionAnchorMessageId: identifierSchema.optional(),
  compressionUpdatedAt: timestampSchema.optional(),
  /**
   * Who wrote `compressionSummary`: the owner's compress command (also when absent) or the
   * engine's own compaction, which the engine resumes instead of summarizing it again.
   */
  compressionSource: quietCompressionSourceSchema.optional(),
  compressionHistory: z
    .array(
      z.object({
        id: z.string().min(1),
        summary: z.string().max(QUIET_COMPRESSION_SUMMARY_LIMIT),
        createdAt: timestampSchema,
      }),
    )
    .optional(),
  goal: quietThreadGoalSchema.optional(),
  // Omitted means "chat". Background threads do work without appearing in Chats; what they tell
  // the owner goes to the threads they report to or start. Visibility never changes because the
  // owner looked.
  visibility: quietThreadVisibilitySchema.optional(),
  /**
   * Set on a thread a schedule or signal run started with `send_to_thread` to `new`: what started
   * it and the event behind it. Nothing runs in such a thread until the owner writes there.
   */
  startedFrom: quietThreadStartedFromSchema.optional(),
  // The latest owner steering message and the agent's acknowledgement of it.
  steering: z
    .object({
      messageId: identifierSchema,
      runId: identifierSchema,
      createdAt: timestampSchema,
      acknowledgement: z
        .object({
          messageId: identifierSchema,
          content: z.string().min(1).max(1_000),
          createdAt: timestampSchema,
        })
        .optional(),
    })
    .optional(),
  /** Messages waiting for the conversation to be free, oldest first; omitted when there are none. */
  inbox: z.array(quietInboxItemSchema).max(QUIET_INBOX_LIMIT).optional(),
};
export const quietThreadSchema = z.object(quietThreadFields);
export const quietMessageKindSchema = z.enum([
  "text",
  "thinking",
  "tool-start",
  "tool-update",
  "tool-end",
  "approval",
]);
export const quietMessageFields = {
  id: identifierSchema,
  threadId: identifierSchema,
  runId: identifierSchema.optional(),
  role: z.enum(["user", "assistant", "tool", "system"]),
  content: z.string(),
  attachments: z.array(identifierSchema),
  kind: quietMessageKindSchema.optional(),
  toolCallId: identifierSchema.optional(),
  toolName: z.string().min(1).max(1_000).optional(),
  toolInput: z.json().optional(),
  isError: z.boolean().optional(),
  /**
   * On a browser tool result: the browser facts its details carried, such as the step's screenshot.
   * A client that predates a value of the envelope drops the envelope, not the message.
   */
  browser: browserDetailsSchema.optional().catch(undefined),
  provenance: quietMessageProvenanceSchema.optional(),
  /**
   * On a tool result a model request has replayed as history: how many leading and trailing
   * characters of its content it kept. Later replays keep the same ones, so the model and its
   * prompt cache see the same bytes whatever model the conversation moves to.
   */
  sentResult: z
    .strictObject({ head: z.number().int().nonnegative(), tail: z.number().int().nonnegative() })
    .optional(),
  /**
   * True on a tool call that may simply be made again if a restart cuts it off: it only reads,
   * or repeating it in the same run cannot act twice. Recorded when the call starts, so a later
   * change to the tool cannot make an interrupted call look safe to repeat.
   */
  replaySafe: z.literal(true).optional(),
  /** True on an owner steer: history replay rewraps this message in the steering marker. */
  steering: z.literal(true).optional(),
  /** True on the partial reply of a run that ended early: stopped, failed, or out of denials. */
  interrupted: z.literal(true).optional(),
  reactions: z
    .array(z.object({ author: z.string().min(1).max(200), emoji: z.string().min(1).max(64) }))
    .max(100)
    .optional(),
  origin: quietMessageOriginSchema.optional(),
  /** Things an agent message shows besides its text, such as the email it is about. */
  cards: z.array(quietMessageCardSchema).max(QUIET_MESSAGE_CARD_LIMIT).optional(),
  /**
   * True on a message Quiet sent to reach the owner on its own initiative, such as what background
   * work tells them or a notice. It stays unread until the owner reads the conversation.
   */
  outreach: z.literal(true).optional(),
  /** What a background memory review changed; set on a system message with no text. */
  memoryUpdate: memoryUpdateSchema.optional(),
  /** How large Quiet's context was before and after the compaction this system message stands for. */
  compaction: z
    .object({
      tokensBefore: z.number().int().nonnegative().optional(),
      tokensAfter: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * Set on a report delivered into this thread from elsewhere, such as a schedule run's. It is
   * agent-authored evidence, never the owner's words.
   */
  delivered: z.object(quietMessageDeliveredFields).optional(),
  createdAt: timestampSchema,
  sequence: z.number().int().nonnegative().optional(),
};
export const quietMessageSchema = z.object(quietMessageFields);
export type QuietThread = z.infer<typeof quietThreadSchema>;
/** Whether a thread belongs to the background work overview rather than Chats. */
// `visibility` is typed loosely (not `Pick<QuietThread, "visibility">`) so a client-tolerant
// thread, whose `visibility` can also be "unknown" (see QuietClientThread), can call this too.
export function threadVisibility(thread: { visibility?: string }) {
  return thread.visibility ?? "chat";
}
/** Threads that started as background work: a chat Quiet started, or a schedule or helper started. */
export function isThreadBackgroundBorn(thread: {
  visibility?: string;
  activity?: { origin?: string };
}) {
  const origin = thread.activity?.origin;
  return threadVisibility(thread) === "background" || (origin !== undefined && origin !== "owner");
}
export function threadCompressionHistory(
  thread: Pick<
    QuietThread,
    "id" | "compressionHistory" | "compressionSummary" | "compressionUpdatedAt"
  >,
) {
  if (thread.compressionHistory) return thread.compressionHistory;
  if (!thread.compressionSummary || thread.compressionUpdatedAt === undefined) return [];
  return [
    {
      id: `compression:${thread.id}:${thread.compressionUpdatedAt}`,
      summary: thread.compressionSummary,
      createdAt: thread.compressionUpdatedAt,
    },
  ];
}
export type QuietMessage = z.infer<typeof quietMessageSchema>;

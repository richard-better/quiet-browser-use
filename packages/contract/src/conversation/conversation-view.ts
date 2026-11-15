import { z } from "zod";
import { egressGrantRequestSchema, grantEffectSchema } from "../personal-data/grants";
import { approvalRiskTierSchema } from "./approvals";
import { quietAskSchema } from "./asks";
import { networkLogFileSchema, recordingFileSchema } from "./browser-evidence";
import { generatedUiBlockSchema } from "./generated-ui";
import { quietClientMessageCardsSchema } from "./message-cards";
import { memoryUpdateSchema } from "./memory-update";
import { lenientEnum } from "../shared/lenient-enum";

export { memoryDocumentSchema, memoryUpdateSchema } from "./memory-update";
export type { MemoryDocument, MemoryUpdate } from "./memory-update";

/**
 * What Quiet's apps get of a conversation, and nothing more: what the screens show at three
 * levels. The chat shows bubbles, cards and one line per stretch of work; tapping a work line
 * opens that turn's steps; a step opens its disclosures. Every field below is something a screen
 * renders or an answer the owner sends back. Model messages, prompts, approval evidence and full
 * tool output stay on Quiet.
 */

const key = z.string().min(1).max(500);
const at = z.number().int().nonnegative();
const text = z.string();

/** A file the owner sent, shown by its reference and read from Quiet when opened. */
export const chatAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mediaType: z.string(),
  size: z.number().int().nonnegative(),
});
export type ChatAttachment = z.infer<typeof chatAttachmentSchema>;

/** A file the turn changed, as the summary under its last message lists it. */
export const chatChangedFileSchema = z.object({
  path: z.string(),
  name: z.string(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
});
export type ChatChangedFile = z.infer<typeof chatChangedFileSchema>;

/**
 * A question Quiet's message asks the owner, with what it asks with. The owner answers with a
 * message of their own that names it (`answering`), from the bubble, the sheet, Now or the composer.
 */
export const chatAskSchema = quietAskSchema.and(
  z.object({
    /** Names the ask; an answer carries it. */
    id: z.string().min(1),
    /** No answer has come yet. */
    open: z.boolean(),
    /** Quiet is waiting on it: in ask_user_wait, or its turn ended with the ask still open. */
    waiting: z.literal(true).optional(),
    /** T3 Code asked it, not Quiet: Quiet sends the owner's answer to T3 Code word for word. */
    from: z.literal("t3").optional(),
  }),
);
export type ChatAsk = z.infer<typeof chatAskSchema>;

/** A screenshot the browser saved at a step, fetched by its artifact. */
export const chatScreenshotSchema = z.object({
  artifactId: z.string().min(1),
  title: text,
  url: text,
});
export type ChatScreenshot = z.infer<typeof chatScreenshotSchema>;

/** Reactions on a message: Quiet's badge and the owner's own thumbs. */
const reactionFields = {
  quietReaction: z.string().min(1).optional(),
  ownerReaction: z.string().min(1).optional(),
};

/** What the owner typed. */
export const chatOwnerItemSchema = z.object({
  kind: z.literal("owner"),
  key,
  text,
  at: at.optional(),
  /** The command that sent it, so the device that sent it can find it. */
  request: z.string().min(1).optional(),
  /** The run it started. */
  run: z.string().optional(),
  attachments: z.array(chatAttachmentSchema).optional(),
  files: z.array(chatChangedFileSchema).optional(),
  /** The ask this message answers, by its id. */
  answering: z.string().min(1).optional(),
  ...reactionFields,
});

/**
 * What Quiet said: one saved message, split into bubbles by the client. A message shows whole
 * once it is saved, never while its model is still writing it.
 */
export const chatReplyItemSchema = z.object({
  kind: z.literal("reply"),
  key,
  text,
  at: at.optional(),
  /** The run that wrote it, so the thread timeline can pick out its turn. */
  run: z.string().optional(),
  cards: quietClientMessageCardsSchema.optional(),
  /** The question this message asks the owner. */
  ask: chatAskSchema.optional(),
  files: z.array(chatChangedFileSchema).optional(),
  /** The interface blocks the reply carries, with their saved state. */
  ui: z.array(generatedUiBlockSchema).optional(),
  /** The reply failed; its text is the error. */
  failed: z.literal(true).optional(),
  /** The reply was cut off. */
  interrupted: z.literal(true).optional(),
  ...reactionFields,
});

/**
 * A background run's message the runtime refused to send where it meant, held in the run's home
 * thread. `ready` shows "Send to <title>"; `sent` shows "Sent to <title>".
 */
export const chatRefusedSendSchema = z.object({
  /** The entry the owner's tap names in `thread.forward`. */
  entryId: z.number().int().positive().safe(),
  threadId: key,
  title: text,
  state: lenientEnum(["ready", "sent"]),
});

/**
 * A compact line for something that is not a bubble, such as the owner's answer to a card. Its
 * `event` says what it is: what Quiet or a schedule started the conversation with (`start`), a
 * message from another agent (`agent`), Quiet's reply to one (`reply`), a background run's report
 * delivered to the thread (`report`), a thread Quiet began on its own (`started-by-quiet`), or a
 * step of the process such as an answered card (`process`, also when absent).
 */
export const chatEventItemSchema = z.object({
  kind: z.literal("event"),
  key,
  label: text,
  /** Shown when the line is opened. */
  text: text.optional(),
  at: at.optional(),
  event: lenientEnum([
    "process",
    "agent",
    "start",
    "reply",
    "report",
    "started-by-quiet",
  ]).optional(),
  /** Who sent it: the agent, or who started the conversation. */
  sender: text.optional(),
  /** For `started-by-quiet`: the short reason Quiet began the thread on its own. */
  why: text.optional(),
  /** What started the conversation, such as a schedule, and what it names that started it. */
  start: z.object({ reason: text, source: z.string().optional() }).optional(),
  /**
   * How a schedule run's report was delivered: `silent` shows collapsed and leaves the thread
   * read; `wake` started a turn and shows open.
   */
  delivery: z.enum(["silent", "wake"]).optional(),
  /** A wake report into a pinned chat that the owner has not read yet: Chats shows it as a row. */
  sentToChats: z.literal(true).optional(),
  /**
   * The thread this line is about, which opens it: the sender of a message from a chat, or the
   * thread a message was sent to.
   */
  thread: key.optional(),
  /** A send the runtime refused that the owner can send now, from its own line (refused-sends.ts). */
  send: chatRefusedSendSchema.optional(),
  attachments: z.array(chatAttachmentSchema).optional(),
  ...reactionFields,
});

/** A notice from Quiet itself rather than its words, such as a failed run. */
export const chatNoticeItemSchema = z.object({
  kind: z.literal("notice"),
  key,
  text,
  at: at.optional(),
  /** `error` for a failure; `alert` for an action Quiet stopped or needed the owner for. */
  tone: z.enum(["alert", "error"]).optional(),
  /** The runtime notice's name, such as "New destination", that a client shows as its line. */
  label: text.optional(),
});

/** A divider for an event that woke Quiet up, such as a helper's report. */
export const chatDividerItemSchema = z.object({
  kind: z.literal("divider"),
  key,
  label: text,
  at: at.optional(),
  /** The helper thread whose report woke Quiet, so a client can match the thread by its id. */
  thread: z.string().min(1).optional(),
});

/** Where Quiet summarized the conversation so far to keep its context short. */
export const chatCompactionItemSchema = z.object({
  kind: z.literal("compaction"),
  key,
  /** The summary that stands for everything before this point in Quiet's context. */
  summary: text,
  /** How many tokens Quiet's context held at its last model request before the compaction. */
  tokensBefore: z.number().int().nonnegative().optional(),
  /** How many tokens its first model request after the compaction sent; absent until it makes one. */
  tokensAfter: z.number().int().nonnegative().optional(),
  at: at.optional(),
});

/** What a background memory review changed, as a compact line that opens the changed document. */
export const chatMemoryUpdateItemSchema = memoryUpdateSchema.extend({
  kind: z.literal("memory-update"),
  key,
  at: at.optional(),
});

/** One stretch of Quiet's work between two things it said; opens the turn's work log. */
export const chatWorkItemSchema = z.object({
  kind: z.literal("work"),
  /** Names the work log: `GET /v1/durable/view/worklog?turn=`. */
  key,
  /** What the work was for once done; what it is doing while it runs. */
  title: text,
  /** While it runs: what Quiet is doing now, in its own words when it wrote any. */
  status: text.optional(),
  running: z.boolean(),
  failed: z.boolean(),
  /** How many steps of Quiet's own the stretch took, and how many did not go through. */
  steps: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  startedAt: at.optional(),
  endedAt: at.optional(),
  /** The one line a turn a helper's report started shows in place of the work line. */
  marker: text.optional(),
  run: z.string().optional(),
  /** The browser's latest screenshot while the work runs. */
  screenshot: chatScreenshotSchema.optional(),
  /** The owner stopped the run this work belongs to. */
  stopped: z.literal(true).optional(),
});

export const chatItemSchema = z.discriminatedUnion("kind", [
  chatOwnerItemSchema,
  chatReplyItemSchema,
  chatEventItemSchema,
  chatNoticeItemSchema,
  chatDividerItemSchema,
  chatCompactionItemSchema,
  chatMemoryUpdateItemSchema,
  chatWorkItemSchema,
]);
export type ChatItem = z.infer<typeof chatItemSchema>;
export type ChatMemoryUpdateItem = z.infer<typeof chatMemoryUpdateItemSchema>;
export type ChatWorkItem = z.infer<typeof chatWorkItemSchema>;
export type ChatReplyItem = z.infer<typeof chatReplyItemSchema>;

/** An action waiting for the owner's approval, as its card shows it. */
export const pendingApprovalSchema = z.object({
  id: z.string().min(1),
  title: text,
  detail: text,
  /** The task that waits for the answer, and the digest of the exact action it approves. */
  wait: z.number().int().positive(),
  digest: z.string().min(1),
  reason: text.optional(),
  rule: text.optional(),
  /** The owner's own rule that asked for this card, as the card names it. */
  ownerRule: z
    .object({ rung: z.enum(["allow", "ask", "hand-off"]).catch("ask"), text })
    .optional()
    .catch(undefined),
  /** What the provenance policy noticed, in words. */
  signals: z.array(text).optional(),
  /** How much the action can cost, as the card's risk label says. */
  tier: approvalRiskTierSchema.optional(),
  /** The owner has to type the confirmation word to allow it. */
  confirm: z.literal(true).optional(),
  expiresAt: at.optional(),
  intent: text.optional(),
  /** The action's effect and targets, for the scopes the owner may allow it for. */
  action: z
    .object({
      toolName: z.string(),
      effect: grantEffectSchema,
      recipients: z.array(z.string()),
      hosts: z.array(z.string()),
    })
    .optional(),
  /** The network access the approval asks for. */
  grant: egressGrantRequestSchema.optional(),
});
export type PendingApproval = z.infer<typeof pendingApprovalSchema>;

/** An offer to connect an integration. */
export const pendingOfferSchema = z.object({
  id: z.string().min(1),
  integration: z.string().min(1),
  name: text,
  description: text,
  reason: text,
  /** The chat item it shows under: the last of the exchange that offered it. */
  after: key.optional(),
});

/** A message waiting in the conversation's inbox until Quiet takes it. */
export const queuedMessageSchema = z.object({
  /** Names it to withdraw it. */
  id: z.string().min(1),
  text,
  attachments: z.number().int().nonnegative(),
  /** Sent to steer the running turn. */
  steer: z.literal(true).optional(),
});

export const chatPlanStepSchema = z.object({
  id: z.string(),
  content: text,
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
});
export type ChatPlanStep = z.infer<typeof chatPlanStepSchema>;

/** A helper this conversation started, as its dock, cards and work log show it now. */
export const chatHelperSchema = z.object({
  /** The helper's own thread id, which opens it. */
  id: z.string().min(1),
  title: text,
  state: z.enum(["running", "waiting", "reported", "stopped"]),
  report: z
    .object({
      status: z.enum(["done", "blocked", "needs_decision", "needs_owner"]),
      answer: text,
      tab: z.string().optional(),
      url: z.string().optional(),
    })
    .optional(),
  /** Tabs it holds in its parent's browser. */
  tabs: z.array(z.string()),
  role: z.string().optional(),
  access: z.enum(["public", "owner"]),
  /** 1 for a helper of the conversation, 2 for a helper's helper. */
  depth: z.union([z.literal(1), z.literal(2)]),
  /** The task that runs it, while the owner can still stop it. */
  stop: z.number().int().positive().optional(),
});
export type ChatHelper = z.infer<typeof chatHelperSchema>;

/** The chat view's fields beside its items; each is absent when it has nothing to show. */
const chatViewFields = {
  /** Retained physical claims, independent of task status and process lifetime. */
  resourceStopping: z.literal(true),
  /** The run Quiet is working on, while it works. */
  run: z.object({
    id: z.string().min(1),
    status: z.enum(["running", "waiting-approval", "waiting-input"]),
    startedAt: at,
  }),
  approvals: z.array(pendingApprovalSchema),
  offers: z.array(pendingOfferSchema),
  queued: z.array(queuedMessageSchema),
  plan: z.array(chatPlanStepSchema),
  helpers: z.array(chatHelperSchema),
  /**
   * For a helper's own conversation: the conversation that started it, how it stands, and every
   * answer it reported, in order.
   */
  helper: chatHelperSchema.extend({
    parent: z.string().min(1),
    answers: z.array(text).optional(),
  }),
  /** The model and settings the thread menu shows. */
  agent: z.object({
    model: z.string().optional(),
    reasoning: z.string().optional(),
    workspace: z.string().optional(),
  }),
};
type ChatViewFields = typeof chatViewFields;
// SAFETY: Object.keys of chatViewFields lists exactly that object's own field names.
const fieldNames = Object.keys(chatViewFields) as (keyof ChatViewFields)[];
/** The chat view's fields beside its items, which a `view.patch` sets. */
export const chatViewFieldNames: readonly (keyof ChatViewFields)[] = fieldNames;

function eachField(wrap: (schema: z.ZodType) => z.ZodType) {
  return Object.fromEntries(
    Object.entries(chatViewFields).map(([name, schema]) => [name, wrap(schema)]),
  );
}

/** The chat level: everything the conversation screen shows outside a work log. */
export const chatViewSchema = z.object({
  items: z.array(chatItemSchema),
  // SAFETY: eachField keeps every name of chatViewFields and wraps that field's own schema.
  ...(eachField((schema) => schema.optional()) as {
    [Name in keyof ChatViewFields]: z.ZodOptional<ChatViewFields[Name]>;
  }),
});
export type ChatView = z.infer<typeof chatViewSchema>;

/** Labels of a step's disclosures, in the order the step shows them. */
export const stepDisclosureLabelSchema = z.enum(["Brief", "Details", "Report"]);

/** A helper's standing, as a card under the step where Quiet heard back from it. */
export const workStepHelperSchema = z.object({
  thread: z.string(),
  title: text,
  status: z.enum(["blocked", "done", "needs_decision", "needs_owner", "running", "stopped"]),
  statusLabel: text,
  result: text.optional(),
});

/** One row of a work log. */
export const workStepSchema = z.object({
  /** Names the step: `GET /v1/durable/view/step?turn=&step=`. */
  key,
  kind: z.enum(["action", "look", "owner", "helper", "failed", "note"]),
  title: text,
  running: z.literal(true).optional(),
  detail: text.optional(),
  meta: text.optional(),
  factualKind: text.optional(),
  /** When the owner did something. */
  at: at.optional(),
  /** The helper this step is about, by its thread id. */
  thread: z.string().optional(),
  /** A failed step Quiet got through afterwards. */
  recovered: z.literal(true).optional(),
  screenshot: chatScreenshotSchema.optional(),
  /** The browser's recording of the step's last minute, when the step failed or was uncertain. */
  recording: recordingFileSchema.optional(),
  /** The browser's network log (HAR) of the step, when it saved one. */
  networkLog: networkLogFileSchema.optional(),
  helpers: z.array(workStepHelperSchema).optional(),
  /** The disclosures this step has; their text is the step detail. */
  more: z.array(stepDisclosureLabelSchema).optional(),
});
export type WorkStep = z.infer<typeof workStepSchema>;

/** The work log level: one turn's steps behind its work line. */
export const turnWorkLogSchema = z.object({
  turn: key,
  /** What the owner asked for in this turn. */
  request: text.optional(),
  title: text,
  running: z.boolean(),
  failed: z.boolean(),
  startedAt: at.optional(),
  endedAt: at.optional(),
  steps: z.array(workStepSchema),
});
export type TurnWorkLog = z.infer<typeof turnWorkLogSchema>;

/** The step detail level: the text behind one step's disclosures. */
export const stepDetailSchema = z.object({
  turn: key,
  step: key,
  disclosures: z.array(
    z.object({
      label: stepDisclosureLabelSchema,
      sections: z.array(
        z.object({
          title: text.optional(),
          text,
          monospaced: z.literal(true).optional(),
        }),
      ),
    }),
  ),
});
export type StepDetail = z.infer<typeof stepDetailSchema>;

/**
 * Live updates over the shared socket. The client attaches with `view.attach`, naming the work
 * log it has open, if any, and changes it with `view.follow`. Quiet answers with a `view.chat`
 * snapshot and then changes, each numbered: a gap means the client attaches again.
 */
export const viewAttachSchema = z.object({
  type: z.literal("view.attach"),
  subscriptionId: z.string().min(1),
  ownerId: z.string().min(1),
  datasetId: z.string().min(1),
  conversationKey: z.string().min(1),
  conversationId: z.number().int().nonnegative(),
  turn: key.optional(),
});
export const viewFollowSchema = z.object({
  type: z.literal("view.follow"),
  subscriptionId: z.string().min(1),
  turn: key.nullable(),
});

const update = {
  subscriptionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
};

/** Each field of the chat view but its items, as a change sets it; `null` clears it. */
export const chatFieldsPatchSchema = z.object(
  // SAFETY: eachField keeps every name of chatViewFields and wraps that field's own schema.
  eachField((schema) => schema.nullable().optional()) as {
    [Name in keyof ChatViewFields]: z.ZodOptional<z.ZodNullable<ChatViewFields[Name]>>;
  },
);
export type ChatViewFieldsPatch = z.infer<typeof chatFieldsPatchSchema>;

export const viewUpdateSchema = z.discriminatedUnion("type", [
  /** The whole chat; always the first update of an attachment. */
  z.object({ type: z.literal("view.chat"), ...update, chat: chatViewSchema }),
  /**
   * A change to the chat: the items after the first `keep` of the previous view are replaced by
   * `tail`, and each other field in `set` replaces that field.
   */
  z.object({
    type: z.literal("view.patch"),
    ...update,
    keep: z.number().int().nonnegative().optional(),
    tail: z.array(chatItemSchema).optional(),
    set: chatFieldsPatchSchema.optional(),
  }),
  /**
   * The followed work log: its header whole, and its steps after the first `keep` of the previous
   * work log update replaced by `steps`. Without a header the turn is no longer in the chat.
   */
  z.object({
    type: z.literal("view.worklog"),
    ...update,
    turn: key,
    header: turnWorkLogSchema.omit({ steps: true, turn: true }).optional(),
    keep: z.number().int().nonnegative(),
    steps: z.array(workStepSchema),
  }),
]);
export type ViewUpdate = z.infer<typeof viewUpdateSchema>;

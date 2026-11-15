import { z } from "zod";
import {
  QUIET_THREAD_PREVIEW_MAX_LENGTH,
  QUIET_THREAD_ENDINGS_MAX,
  quietThreadEndedSchema,
  quietThreadRunSchema,
  quietThreadSentToChatsSchema,
} from "./thread-summary";
import { quietThreadStartedFromSchema } from "./threads";

/**
 * What Quiet's apps get of a conversation for their lists of chats: one summary per
 * conversation, kept by Quiet as the conversation changes, so a list never reads a transcript.
 */

const at = z.number().int().nonnegative();
/** The longest line a thread's state carries. */
export const QUIET_THREAD_STATE_LINE_MAX = 120;
const preview = z.string().min(1).max(QUIET_THREAD_PREVIEW_MAX_LENGTH);

/**
 * Who started a chat: the owner, Quiet on its own, one of the owner's schedules, or a
 * conversation that handed the work to a helper.
 */
export const chatOriginSchema = z.enum(["owner", "quiet", "schedule", "helper", "todo"]);
export type ChatOrigin = z.infer<typeof chatOriginSchema>;

/** The newest message in a chat from either side. */
export const chatLastMessageSchema = z.object({
  by: z.enum(["owner", "quiet"]),
  text: preview,
  at: at.optional(),
});
export type ChatLastMessage = z.infer<typeof chatLastMessageSchema>;

export const chatSummarySchema = z.object({
  /** The thread id a device opens the chat by. */
  id: z.string().min(1),
  conversationKey: z.string().min(1),
  conversationId: z.number().int().nonnegative(),
  title: z.string(),
  archived: z.boolean(),
  pinned: z.boolean(),
  /** The file path of the icon Quiet drew for the pinned chat, fetched like any owner file. */
  icon: z.string().min(1).optional(),
  origin: chatOriginSchema,
  /** The message that opened the chat as the owner saw it. */
  opening: preview.optional(),
  lastMessage: chatLastMessageSchema.optional(),
  /** Quiet's newest message, whoever spoke last. */
  latestReply: preview.optional(),
  /** Messages of the owner and Quiet with text, as their model records hold them. */
  messageCount: z.number().int().nonnegative(),
  /** What waits on the owner here; absent when nothing does. */
  waiting: z
    .object({
      approvals: z.number().int().nonnegative(),
      questions: z.number().int().nonnegative(),
    })
    .optional(),
  /** The newest message Quiet sent on its own that the owner has not read, by its entry. */
  unreadOutreach: z.number().int().positive().optional(),
  /** Quiet is working here or in one of its helpers, or the owner's message waits for it. */
  running: z.boolean(),
  /** The run Quiet works on here while it works: what it is doing now, and when it started. */
  run: quietThreadRunSchema.optional(),
  /**
   * How this chat's background runs ended, newest first, up to QUIET_THREAD_ENDINGS_MAX; a helper
   * lists its one report. For the lists of background work and activity.
   */
  endings: z.array(quietThreadEndedSchema).max(QUIET_THREAD_ENDINGS_MAX).optional(),
  /** The schedule or signal run that started this chat, when one did. */
  startedFrom: quietThreadStartedFromSchema.optional(),
  /**
   * An owner thread's state for Home and Threads: derived from durable facts, with the one-line
   * report its state helper wrote, marked `stale` while the latest ended run has none. The line is
   * untrusted text. A client that predates a status drops the state, not the chat.
   */
  state: z
    .object({
      status: z.enum(["needs-you", "working", "done", "waiting", "open"]),
      line: z.string().min(1).max(QUIET_THREAD_STATE_LINE_MAX).optional(),
      stale: z.boolean(),
      updatedAt: at,
    })
    .optional()
    .catch(undefined),
  /** The Home message this thread's work was first handed from, and the handoff. */
  handedFrom: z
    .object({ homeEntryId: z.number().int().positive(), handoffId: z.string().min(1) })
    .optional(),
  /**
   * A wake report into this pinned chat that the owner has not read: while set, Chats lists the
   * pin as an ordinary row showing the report, which opens the chat at it.
   */
  sentToChats: quietThreadSentToChatsSchema.optional(),
  /** The chat's own approval choices, which override the owner's defaults. */
  approvalMode: z.enum(["smart", "yolo"]).optional(),
  approvalEscalation: z.enum(["ask", "notify"]).optional(),
  /** The owner's feedback notes on the chat. */
  feedback: z
    .array(
      z.object({
        id: z.string(),
        text: z.string(),
        createdAt: at,
        messageId: z.string().optional(),
      }),
    )
    .optional(),
});
export type ChatSummary = z.infer<typeof chatSummarySchema>;

/** `GET /v1/durable/chats`: every chat of the owner's dataset, which it names. */
const datasetSchema = z.object({ ownerId: z.string().min(1), datasetId: z.string().min(1) });
export const chatListSchema = z.object({
  identity: datasetSchema,
  chats: z.array(chatSummarySchema),
});
export type ChatList = z.infer<typeof chatListSchema>;

/**
 * Following the list over the shared socket: the client sends `chats.attach`, Quiet answers with
 * the whole list and then each change, numbered; a gap means the client attaches again.
 */
export const chatsAttachSchema = z.object({
  type: z.literal("chats.attach"),
  subscriptionId: z.string().min(1),
});

const update = { subscriptionId: z.string().min(1), seq: z.number().int().nonnegative() };

export const chatsUpdateSchema = z.discriminatedUnion("type", [
  /** Every chat; always the first update of an attachment. */
  z.object({
    type: z.literal("chats.list"),
    ...update,
    identity: datasetSchema,
    chats: z.array(chatSummarySchema),
  }),
  /** Chats that changed or appeared, whole, and chats that are gone, by id. */
  z.object({
    type: z.literal("chats.changed"),
    ...update,
    set: z.array(chatSummarySchema).optional(),
    removed: z.array(z.string().min(1)).optional(),
  }),
]);
export type ChatsUpdate = z.infer<typeof chatsUpdateSchema>;

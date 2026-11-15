import { z } from "zod";
import { lenientEnum } from "../shared/lenient-enum";

/** The longest preview a thread catalog record carries; clients truncate further for display. */
export const QUIET_THREAD_PREVIEW_MAX_LENGTH = 280;

const previewSchema = z.string().min(1).max(QUIET_THREAD_PREVIEW_MAX_LENGTH);

/**
 * A wake report into a pinned thread that the owner has not read: Chats lists the thread as an
 * ordinary row showing the report, and the row leaves once the owner reads it.
 */
export const quietThreadSentToChatsSchema = z.object({
  entryId: z.number().int().positive(),
  sender: z.string().min(1).max(1_000),
  text: previewSchema,
  at: z.number().int().nonnegative(),
});

/** The thread's latest run; `status` stays an open string, see `quietThreadSummarySchema`. */
export const quietThreadRunSchema = z.object({
  id: z.string().min(1).max(512),
  status: z.string().min(1).max(64),
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /** What the run is doing now, in a line, while it works. */
  activity: previewSchema.optional(),
});
export type QuietThreadRun = z.infer<typeof quietThreadRunSchema>;

/** The most endings a thread lists, newest first; older ones are not kept in its summary. */
export const QUIET_THREAD_ENDINGS_MAX = 20;

/** How a run of a thread's background work ended: what it said, and whether it reached the owner. */
export const quietThreadEndedSchema = z.object({
  runId: z.string().min(1).max(512),
  outcome: lenientEnum(["reached-out", "silent", "done", "blocked", "failed", "stopped"] as const),
  summary: previewSchema.optional(),
  at: z.number().int().nonnegative(),
  /**
   * Background work that reported into its parent thread: the thread and the report's message in
   * it, which the owner opens from the ending. Absent for work that opened a thread of its own.
   */
  reportedIn: z
    .object({ threadId: z.string().min(1).max(512), messageId: z.string().min(1).max(512) })
    .optional(),
});
export type QuietThreadEnded = z.infer<typeof quietThreadEndedSchema>;

/**
 * What a thread list needs to summarize a thread without its transcript. The Runtime attaches it
 * to thread catalog records, so a device can preview threads it has never opened.
 */
export const quietThreadSummarySchema = z.object({
  /** Owner and Quiet text messages; tool steps and reasoning are not counted. */
  messageCount: z.number().int().nonnegative(),
  lastMessageAt: z.number().int().nonnegative().optional(),
  /** Quiet's latest reply that a person would see, never a silent scheduled output. */
  latestReply: previewSchema.optional(),
  /**
   * The message that opened the thread as the owner saw it: their first message, or Quiet's first
   * message to them when Quiet started the thread. Prompts Quiet wrote for itself, such as
   * onboarding or a schedule's instruction, are never used.
   */
  opening: previewSchema.optional(),
  /** Who opened the thread: the owner, or Quiet on its own initiative. */
  startedBy: z.enum(["owner", "quiet"]).optional(),
  /** Who started the thread, telling a schedule's and a helper's threads apart from Quiet's own. */
  origin: lenientEnum(["owner", "quiet", "schedule", "helper", "todo"]).optional(),
  /** The newest message in the thread from either side. */
  lastMessage: z
    .object({
      by: lenientEnum(["owner", "quiet"]),
      text: previewSchema,
      at: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * A working helper's latest step: the tool it called and, when small, its arguments, so a
   * list of helpers can say what each one is doing without loading its transcript.
   */
  step: z
    .object({
      tool: z.string().min(1).max(200),
      input: z.json().optional(),
      at: z.number().int().nonnegative(),
    })
    .optional(),
  /**
   * The thread's latest run, so a device can show what is working right now, in any thread, without
   * loading transcripts. `status` is a run status; it stays an open string so that a status added
   * later does not make older clients reject the whole record.
   */
  run: quietThreadRunSchema.optional(),
  /**
   * How the thread's background runs ended, newest first, up to QUIET_THREAD_ENDINGS_MAX, so a
   * list of background work and of activity can say each without loading the thread. Absent until
   * background work ended in the thread.
   */
  endings: z.array(quietThreadEndedSchema).max(QUIET_THREAD_ENDINGS_MAX).optional(),
  /**
   * What in the thread waits on the owner, so a conversation list can say which threads need
   * them without loading transcripts. Absent when nothing does, and from older runtimes.
   */
  attention: z
    .object({
      /** Approvals the owner has to decide for a run that is still going. */
      approvals: z.number().int().nonnegative(),
      /** Questions Quiet asked that the owner has not answered or skipped. */
      questions: z.number().int().nonnegative(),
      /** Messages Quiet sent on its own initiative that the owner has not read yet. */
      unreadOutreach: z.number().int().nonnegative(),
      /** The newest unread outreach message; a read acknowledgement names it. */
      latestOutreachId: z.string().min(1).max(512).optional(),
    })
    .optional(),
  /** The wake report into this pinned thread that the owner has not read, when there is one. */
  sentToChats: quietThreadSentToChatsSchema.optional(),
});
export type QuietThreadSummary = z.infer<typeof quietThreadSummarySchema>;

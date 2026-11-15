import type { JsonValue } from "@earendil-works/chord/json";
import { z } from "zod";
export type { InboxState as DurableInboxState } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  ConversationView,
  Cursor,
  EntryQuery,
  EntryRecord,
  Page,
  InputSubmissionDraft,
  SubmissionRecord,
  TaskGraph,
  TaskRecord,
  LiveState,
} from "@earendil-works/pi-durable";

/**
 * The id Pi Durable reserves for a dataset's root conversation. Declared here, not re-exported,
 * so clients that read these contracts do not load Pi Durable; `contracts.test.ts` pins it.
 */
export const ROOT_CONVERSATION_ID =
  // SAFETY: 1 is Pi Durable's ROOT_CONVERSATION_ID, which contracts.test.ts compares with this one.
  1 as ConversationId;

/** A selected input, independent of the generation currently answering it. */
export const durableRunSelectorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("entry"), entryId: z.number().int().positive().safe() }),
  z.strictObject({ kind: z.literal("input-request"), requestId: z.string().min(1) }),
]);
export type DurableRunSelector = z.infer<typeof durableRunSelectorSchema>;

/** Application identity is separate from Pi Durable IDs, which are local to a dataset. */
export interface DurableDatasetIdentity {
  readonly ownerId: string;
  readonly datasetId: string;
}

export interface DurableConversationIdentity extends DurableDatasetIdentity {
  readonly conversationKey: string;
  readonly conversationId: ConversationId;
}

/** Who chose a conversation's title: a placeholder, Quiet, or the owner by renaming it. */
export type DurableTitleSource = "placeholder" | "generated" | "user";

/** Who archived a conversation: the idle sweep, or the owner. Absent while it is not archived. */
export type DurableArchivedBy = "auto" | "owner";

export interface DurableConversationMetadata {
  readonly title: string;
  readonly archived: boolean;
  /** Set while archived. An archive recorded without it, from before this field, was the owner's. */
  readonly archivedBy?: DurableArchivedBy;
  readonly pinned?: boolean;
  readonly titleSource?: DurableTitleSource;
  /** The file path of the icon Quiet drew for the pinned conversation. */
  readonly iconRef?: string;
}

export interface DurableConversationSummary extends DurableConversationIdentity {
  readonly metadata: DurableConversationMetadata;
  readonly message_count: number;
  readonly preview?: string;
  readonly latest_assistant_preview?: string;
  readonly last_message_at?: number;
  readonly started_by?: "owner";
  /** The root conversation's own approval choices, which override the owner's defaults. */
  readonly approvalMode?: "smart" | "yolo";
  readonly approvalEscalation?: "ask" | "notify";
  /** The schedule or signal run that started this conversation, and the event behind it. */
  readonly started_from?: {
    readonly kind: "schedule" | "signal" | "unknown";
    readonly id: string;
    readonly name: string;
    readonly runId: string;
    readonly homeThreadId: string;
    readonly createdAt: number;
    readonly trigger?: {
      readonly kind: "email" | "unknown";
      readonly from?: string;
      readonly subject?: string;
    };
  };
  /** Quiet is working in this conversation or one of its helpers, or owner input waits. */
  readonly active?: true;
  /** What waits on the owner here; absent when nothing does. */
  readonly attention?: {
    readonly approvals: number;
    readonly questions: number;
    /** The newest message background work sent the owner here, while they have not read it. */
    readonly unreadOutreachEntryId?: number;
  };
  /** The owner's feedback notes on this conversation. */
  readonly feedback?: readonly {
    readonly id: string;
    readonly text: string;
    readonly createdAt: number;
    readonly messageId?: string;
  }[];
}

/** The mounted active context is a projection of Pi Durable entries, never another transcript. */
export type DurableConversationSnapshot = ConversationView;
export type DurableLiveState = LiveState;
export type DurableHistoryCursor = Cursor;
export type DurableTaskRecord = TaskRecord<JsonValue, JsonValue, JsonValue>;
export type DurableTaskGraph = TaskGraph;
export type DurableEntry = EntryRecord;
export type DurableSubmission = SubmissionRecord;

/** References survive reconnects; bytes live in the application's attachment store. */
export interface DurableAttachmentReference {
  readonly attachmentId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

/** Initial admission is input-only; the runtime always queues busy input as followUp. */
export interface DurableSubmissionInput {
  readonly requestId: string;
  readonly content: InputSubmissionDraft["content"];
}

/**
 * Where an owner input Home handed to a thread came from, with the context Home wrote for it.
 * Provenance only: the input's authority is its ordinary owner admission, never this. Only the
 * runtime's handoff path sets it; client commands with it are refused.
 */
export interface DurableHandoffProvenance {
  readonly handoffId: string;
  readonly homeEntryId: number;
  readonly homeSubmissionId: number;
  /** Home's note: the goal, what is settled, what is open. Absent on an answer to an ask. */
  readonly brief?: string;
  /** The earlier exchange in Home this handoff carries, rendered once. */
  readonly carried?: string;
  /** Home's reply the owner's message followed. */
  readonly homeReply?: string;
}

/** The message a new conversation opens with: an input with nothing yet to answer or wait behind. */
export interface DurableFirstInput {
  readonly requestId: string;
  readonly content: InputSubmissionDraft["content"];
  readonly attachments?: readonly DurableAttachmentReference[];
  readonly timeZone?: string;
  readonly client?: "web" | "ios";
  readonly handoff?: DurableHandoffProvenance;
}

export type DurableConversationCommand = DurableConversationIdentity & {
  readonly requestId: string;
} & (
    | {
        readonly type: "input";
        readonly content: InputSubmissionDraft["content"];
        readonly whenBusy: "followUp" | "steer" | "reject";
        readonly attachments?: readonly DurableAttachmentReference[];
        readonly timeZone?: string;
        readonly client?: "web" | "ios";
        /** Set when Home handed this owner message here (internal; see DurableHandoffProvenance). */
        readonly handoff?: DurableHandoffProvenance;
        /** The ask the owner's message answers, with the picks behind its words from a tap or the sheet. */
        readonly answering?: {
          readonly ask: string;
          readonly answers?: readonly {
            readonly choices: readonly string[];
            readonly text?: string;
          }[];
        };
      }
    | {
        readonly type: "create";
        readonly title: string;
        readonly workspace?: string;
        /** The model and reasoning the owner chose for the new conversation. */
        readonly agent?: Pick<
          import("@earendil-works/pi-durable").AgentChange,
          "model" | "thinkingLevel"
        >;
        /** The approval choices the owner made for this conversation over their defaults. */
        readonly approval?: {
          readonly approvalMode?: "smart" | "yolo";
          readonly approvalEscalation?: "ask" | "notify";
        };
        /**
         * The owner's first message, admitted with the conversation as an input command under its
         * own request ID would be. The create's receipt then carries the input's as `input`.
         */
        readonly input?: DurableFirstInput;
      }
    | {
        readonly type: "metadata";
        readonly patch: {
          readonly title?: string;
          readonly archived?: boolean;
          /** Who archives: the owner unless the idle sweep says otherwise. Ignored without `archived`. */
          readonly archivedBy?: DurableArchivedBy;
          readonly pinned?: boolean;
          /** Asks for the pinned conversation's icon to be drawn again; nothing is stored. */
          readonly regenerateIcon?: true;
        };
      }
    | { readonly type: "compact"; readonly instructions?: string }
    | { readonly type: "fork"; readonly entryId: number; readonly title?: string }
    /**
     * Takes entry `entryId` and everything after it out of the conversation, or the owner's last
     * message and everything after it without one. Answered `rewound`, or `rejected` while busy.
     */
    | { readonly type: "rewind"; readonly entryId?: number }
    /**
     * Starts conversation `branchKey` of its own with this conversation's history through entry
     * `entryId`, or all of it. Answered with the new conversation's key.
     */
    | {
        readonly type: "branch";
        readonly branchKey: string;
        readonly title: string;
        readonly entryId?: number;
      }
    | {
        readonly type: "abort";
        readonly background?: boolean;
        readonly run?: DurableRunSelector;
        /** Stops only this run: once another run works, or none does, the stop does nothing. */
        readonly runTaskId?: number;
      }
    | { readonly type: "stopTask"; readonly taskId: number }
    /** Takes back an owner message still waiting; answered `withdrawn`, or `taken` once placed. */
    | {
        readonly type: "withdraw";
        /** The waiting message: its submission, or the request id of the owner input it is. */
        readonly submissionId?: number;
        readonly inputRequestId?: string;
      }
    /** Rewrites the text of an owner message still waiting; answered `edited`, or `taken` once placed. */
    | {
        readonly type: "edit";
        readonly submissionId?: number;
        readonly inputRequestId?: string;
        readonly content: string;
      }
    /** Makes an owner message still waiting a steer of the run working now; answered `steering`, or `taken`. */
    | {
        readonly type: "steer";
        readonly submissionId?: number;
        readonly inputRequestId?: string;
      }
    | {
        readonly type: "configure";
        readonly agent: import("@earendil-works/pi-durable").AgentChange;
      }
    | { readonly type: "response"; readonly waitId: string; readonly response: JsonValue }
  );

/** The entry a rewind leaves; the entries from `from` through `through` are no longer shown. */
export const REWIND_ENTRY = "quiet.rewind";
const rewindRangeSchema = z.object({
  from: z.number().int().positive().safe(),
  through: z.number().int().positive().safe(),
});

/** Ids of the entries rewinds among `entries` took out of their conversation. */
export function rewoundEntryIds(
  entries: Iterable<{ readonly id: number; readonly kind: string; readonly data?: unknown }>,
) {
  const list = [...entries];
  const removed = new Set<number>();
  for (const entry of list) {
    if (entry.kind !== REWIND_ENTRY) continue;
    const range = rewindRangeSchema.safeParse(entry.data);
    if (!range.success) continue;
    for (const candidate of list)
      if (candidate.id >= range.data.from && candidate.id <= range.data.through)
        removed.add(candidate.id);
  }
  return removed;
}

/** Newest-first, fork-aware history includes entries outside the active head. */
export interface DurableHistoryQuery extends DurableConversationIdentity {
  readonly query: Omit<EntryQuery, "conversationId">;
  readonly cursor?: Cursor;
  readonly limit: number;
}
export type DurableHistoryPage = Page<EntryRecord, Cursor>;

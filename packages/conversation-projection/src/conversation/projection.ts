/* eslint-disable anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof -- Pi Durable records are parsed above and projected into the snapshot shapes the UI reads, like quiet/conversation.ts. */
import {
  approvalReviewFallbackCauseSchema,
  helperTabId,
  parseAnswerContent,
  RELAYED_ANSWER_ENTRY,
  quietApprovalSchema,
  memoryUpdateSchema,
  quietMessageCardSchema,
  quietRunModelFallbackSchema,
  quietThreadDeliveryModeSchema,
  quietThreadSenderKindSchema,
  type QuietClientSnapshot,
} from "@quietlabs/contract";
import {
  REWIND_ENTRY,
  ROOT_CONVERSATION_ID,
  rewoundEntryIds,
  type DurableConversationSummary,
  type DurableEntry,
  type DurableInboxState,
  type DurableLiveState,
} from "@quietlabs/durable-conversation/contracts";
import { browserDetailsSchema } from "@quietlabs/contract/browser-evidence";
import { z } from "zod";
import {
  conversationAgent,
  conversationAssignment,
  conversationCards,
  conversationChildren,
  conversationConnectionOffers,
  conversationFeedback,
  conversationGoal,
  conversationStartedFrom,
  routeConversationId,
  type AttachmentMap,
  type ConversationFrame,
  type HistoryPage,
} from "./frame";
import { contextCompactionText } from "../messages/presentation";
import { askRecords, runningAskWaits } from "./asks";
import { conversationAttention } from "./attention";

type Thread = QuietClientSnapshot["threads"][number];
type Message = QuietClientSnapshot["messages"][number];
type Run = QuietClientSnapshot["runs"][number];
type Approval = QuietClientSnapshot["approvals"][number];
type ConnectOffer = NonNullable<QuietClientSnapshot["connectOffers"]>[number];
type Attachment = QuietClientSnapshot["attachments"][number];

const pendingAttachmentsSchema = z.object({
  inputs: z.array(
    z.object({
      submissionId: z.number().int().nonnegative().nullable(),
      references: z.array(
        z.object({
          attachmentId: z.string().min(1),
          name: z.string(),
          mediaType: z.string(),
          byteLength: z.number().int().nonnegative(),
          sha256: z.string(),
        }),
      ),
    }),
  ),
});

/** Where a thread id points in a Pi Durable dataset. */
export type ThreadTarget = { conversationKey: string; conversationId: number };

/**
 * A conversation's thread id: its key for a root conversation, and `key:id` for a helper or
 * other child conversation in the same namespace.
 */
export function durableThreadId(target: ThreadTarget) {
  return target.conversationId === ROOT_CONVERSATION_ID
    ? target.conversationKey
    : `${target.conversationKey}:${target.conversationId}`;
}

export function threadTarget(threadId: string): ThreadTarget {
  const child = /^(.+):([1-9][0-9]*)$/u.exec(threadId);
  return child
    ? { conversationKey: child[1]!, conversationId: Number(child[2]) }
    : { conversationKey: threadId, conversationId: ROOT_CONVERSATION_ID };
}

/** How an owner input's words show: a browser notice or a connect offer's answer carries a label. */
function ownerAnswer(content: string): Pick<Message, "content" | "origin"> {
  if (content.startsWith(BROWSER_CONTINUATION_PREFIX))
    return {
      content,
      origin: { actor: "quiet", trigger: "internal", label: "Browser control returned" },
    };
  // The owner's answer to a connect offer, labelled with its outcome as the card showed it.
  const label = connectOfferAnswerLabel(content);
  if (label) return { content, origin: { actor: "human", trigger: "composer", label } };
  return { content };
}

function connectOfferAnswerLabel(content: string) {
  const connected = /^I connected (.+) in Quiet\.$/u.exec(content)?.[1];
  if (connected) return `Connected ${connected}`;
  const declined = /^I declined connecting (.+)\.$/u.exec(content)?.[1];
  if (declined) return `Declined connecting ${declined}`;
  const failed = /^Connecting (.+?) failed: /u.exec(content)?.[1];
  if (failed) return `Connecting ${failed} failed`;
  return undefined;
}

/** How a compaction entry wraps its summary for the model. */
const COMPACTION_SUMMARY = /<summary>\n?(?<summary>[\s\S]*?)\n?<\/summary>\s*$/u;

/** The owner-statement ledger a summary carries for the next compaction; the model's, not the owner's. */
const COMPACTION_OWNER_LEDGER = /\s*<quiet-owner-context>[\s\S]*?<\/quiet-owner-context>\s*$/u;

/** How Quiet tells a conversation that the owner returned a browser tab it handed them. */
export const BROWSER_CONTINUATION_PREFIX = "Quiet browser control update: ";

/** Projected message ids number the parts of each model message in blocks of this size. */
const PARTS_PER_MODEL_MESSAGE = 100;

/** The Pi Durable entry and model message that a projected message id came from. */
export function messagePosition(messageId: string) {
  const match = /^entry:([1-9][0-9]*):([0-9]+)$/u.exec(messageId);
  return match
    ? {
        entryId: Number(match[1]),
        messageIndex: Math.floor(Number(match[2]) / PARTS_PER_MODEL_MESSAGE),
      }
    : undefined;
}

/** The message id of a saved entry's first message, which is where its text starts. */
export function entryMessageKey(entryId: number) {
  return `entry:${entryId}:0`;
}

const DEFAULT_WORKSPACE = "/workspace";

/** The catalog record of one conversation, before its detail is loaded. */
function threadRecord(summary: DurableConversationSummary): Thread {
  const at = summary.last_message_at ?? 0;
  const id = durableThreadId(summary);
  const record: Thread = {
    id,
    title: summary.metadata.title,
    workspace: DEFAULT_WORKSPACE,
    createdAt: at,
    updatedAt: at,
    archived: summary.metadata.archived,
    pinned: summary.metadata.pinned ?? false,
    activity: {
      messageCount: summary.message_count,
      ...(summary.last_message_at === undefined ? {} : { lastMessageAt: summary.last_message_at }),
      ...(summary.latest_assistant_preview
        ? { latestReply: summary.latest_assistant_preview.slice(0, 280) }
        : {}),
      ...(summary.preview ? { opening: summary.preview.slice(0, 280) } : {}),
      startedBy: summary.started_by === "owner" ? "owner" : "quiet",
    },
  };
  const attention = summary.attention;
  if (attention)
    record.activity!.attention = {
      approvals: attention.approvals,
      questions: attention.questions,
      unreadOutreach: attention.unreadOutreachEntryId ? 1 : 0,
      // Reading through this message tells Quiet the owner saw the outreach.
      ...(attention.unreadOutreachEntryId
        ? { latestOutreachId: entryMessageKey(attention.unreadOutreachEntryId) }
        : {}),
    };
  // A note's reply is named by its Pi Durable message, which only the loaded conversation resolves.
  if (summary.feedback?.length)
    record.feedback = summary.feedback.map(({ id, text, createdAt }) => ({ id, text, createdAt }));
  if (summary.approvalMode) record.approvalMode = summary.approvalMode;
  if (summary.approvalEscalation) record.approvalEscalation = summary.approvalEscalation;
  if (summary.started_from) record.startedFrom = summary.started_from;
  if (summary.conversationId !== ROOT_CONVERSATION_ID) {
    record.source = "helper";
    record.sourceId = summary.conversationKey;
    // Helpers work in the background, out of the chat list, as they always have.
    record.visibility = "background";
  }
  return record;
}

/** What one mounted conversation shows: its records in the snapshot's shapes. */
export type ConversationProjection = {
  thread: Thread;
  /** Helper threads this conversation started, as its frame describes them. */
  children: Thread[];
  messages: Message[];
  runs: Run[];
  approvals: Approval[];
  connectOffers: ConnectOffer[];
  attachments: Attachment[];
  /** Wait targets of pending approvals, by approval id. */
  approvalTargets: Map<string, { taskId: number; actionDigest?: string }>;
  /** Run aliases this frame proved, by the user entry that started the run. */
  learnedAliases: Map<number, string>;
  /** The Pi Durable entry each message shows, by message id. */
  messageEntries: Map<string, number>;
};

export type ProjectionInput = {
  summary: DurableConversationSummary;
  frame?: ConversationFrame;
  /** Older entries loaded through history pages. */
  history?: HistoryPage;
  /** Request ids this device sent, by the submission each became. */
  submissions?: ReadonlyMap<number, string>;
  /** Request ids already matched to the user entry they started. */
  aliases?: ReadonlyMap<number, string>;
};

const reactionsSchema = z.object({
  messages: z.record(z.string(), z.string()),
  owner: z.record(z.string(), z.string()).optional(),
});
const textPartSchema = z.object({ type: z.literal("text"), text: z.string() });
const userMessageSchema = z.object({
  role: z.literal("user"),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
  timestamp: z.number().optional(),
});
const assistantMessageSchema = z.object({
  role: z.literal("assistant"),
  content: z.array(z.looseObject({ type: z.string() })),
  stopReason: z.string().optional(),
  errorMessage: z.string().optional(),
  timestamp: z.number().optional(),
  api: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  usage: z
    .object({
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
      cacheRead: z.number().int().nonnegative(),
      cacheWrite: z.number().int().nonnegative(),
      reasoning: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
type ModelCall = NonNullable<Run["modelCalls"]>[number];

/** One answered model request, as Developer options count its tokens. */
function modelCall(message: z.infer<typeof assistantMessageSchema>): ModelCall | undefined {
  if (!message.provider || !message.model || !message.api) return undefined;
  const at = message.timestamp ?? 0;
  const usage = message.usage;
  const total = usage ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite : 0;
  return {
    model: `${message.provider}/${message.model}`,
    api: message.api,
    startedAt: at,
    finishedAt: at,
    stopReason: message.stopReason ?? "stop",
    usage:
      usage && total > 0
        ? {
            inputTokens: usage.input,
            outputTokens: usage.output,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: usage.cacheWrite,
            totalTokens: total,
            reasoningTokens:
              usage.reasoning !== undefined && usage.reasoning <= usage.output
                ? usage.reasoning
                : null,
            provenance: "pi-sdk-normalized",
          }
        : null,
    cost: null,
  };
}

const runRecordSchema = z.looseObject({
  stopReason: z
    .enum(["inactivity-timeout", "recovery-exhausted", "tool-loop", "denial-streak"])
    .optional(),
  modelRetries: z.number().int().nonnegative().optional(),
  continuationNudges: z.number().int().nonnegative().optional(),
  reviewerDenials: z.number().int().nonnegative().optional(),
  reviewerFallbacks: z
    .partialRecord(approvalReviewFallbackCauseSchema, z.number().int().positive())
    .optional()
    .catch(undefined),
  modelFallback: quietRunModelFallbackSchema.optional().catch(undefined),
  compactions: z.array(z.number().int().positive()).optional(),
  droppedToolHistoryCharacters: z.number().int().nonnegative().optional(),
  background: z.literal(true).optional(),
  delivered: z.literal(true).optional(),
  contextWindow: z.number().int().positive().optional(),
  configuration: z
    .object({
      model: z.string().min(1),
      reasoning: z.string().min(1),
      tools: z.array(z.string().min(1)),
      adapter: z.object({ name: z.string().min(1), version: z.string().min(1) }),
      observedAt: z.number().int().nonnegative(),
      attempt: z.number().int().positive(),
    })
    .optional(),
});
const runRecordsSchema = z.object({ runs: z.record(z.string(), runRecordSchema) });
const toolResultSchema = z.object({
  role: z.literal("toolResult"),
  toolCallId: z.string(),
  toolName: z.string(),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
  isError: z.boolean().optional(),
  timestamp: z.number().optional(),
  details: z.unknown().optional(),
});
/** A browser result's envelope; one that does not validate is ignored, not the whole result. */
const toolDetailsSchema = z.looseObject({
  browser: browserDetailsSchema.optional().catch(undefined),
});
const thinkingPartSchema = z.object({ type: z.literal("thinking"), thinking: z.string() });
const toolCallPartSchema = z.object({
  type: z.literal("toolCall"),
  id: z.string(),
  name: z.string(),
  arguments: z.json().optional(),
});
/** The owner's tap on a refused send's row: a marker that the send went where the run meant. */
const refusedSendSentSchema = z.object({ refused: z.number().int().positive() });
/** The audit of a message a thread sent; its target is what the sender's thread shows. */
const threadMessageAuditSchema = z.object({
  at: z.number(),
  decision: z.string(),
  mode: z.string().optional(),
  sender: z.object({ kind: z.string() }),
  targetThread: z.object({ threadId: z.string().min(1), title: z.string() }).optional(),
});
const ownerMessageSchema = z.object({
  content: z.string(),
  cards: z.array(quietMessageCardSchema).optional(),
  createdAt: z.number(),
  label: z.string().optional(),
  provenance: z.literal("external").optional(),
  author: z.literal("runtime").optional().catch(undefined),
  /** A refused background send the owner can send from its row (refused-sends.ts in the runtime). */
  refusedSend: z
    .object({ threadId: z.string().min(1), title: z.string(), mode: z.string() })
    .optional()
    .catch(undefined),
  delivered: z
    .object({
      mode: quietThreadDeliveryModeSchema,
      sender: z.string(),
      kind: quietThreadSenderKindSchema,
      id: z.string(),
      sentToChats: z.literal(true).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});
/**
 * The input a report delivered with `wake` starts its turn with. The report already shows as its
 * own message, so the input does not.
 */
const deliveryInputSchema = z.object({ origin: z.literal("delivery") });
const acknowledgementSchema = z.object({ summary: z.string(), createdAt: z.number() });
const browserNoticeSchema = z.object({
  actor: z.enum(["human", "quiet"]),
  tab: z.string(),
  title: z.string().nullable(),
  createdAt: z.number(),
});
const noticeSchema = z.object({
  content: z.string(),
  failure: z.boolean(),
  createdAt: z.number(),
});
const memoryUpdateEntrySchema = memoryUpdateSchema.extend({ createdAt: z.number() });
const decisionSchema = z.object({ value: z.object({ card: quietApprovalSchema }) });

const continuationSchema = z.object({ continuation: z.literal(true) });

/**
 * A user entry someone sent, rather than the runtime's own prompt to keep a turn going, such as
 * asking it to finish what it announced; the owner never sees those.
 */
function isInput(entry: DurableEntry) {
  return entry.kind === "pi.user" && !continuationSchema.safeParse(entry.data).success;
}

function isRunBoundary(entry: DurableEntry) {
  return isInput(entry) || entry.kind === "quiet.todo-opening";
}

function partsText(content: string | readonly { type: string }[]) {
  if (typeof content === "string") return content;
  return content
    .flatMap((part) => {
      const text = textPartSchema.safeParse(part);
      return text.success ? [text.data.text] : [];
    })
    .join("");
}

function liveState(frame?: ConversationFrame) {
  // SAFETY: built-in pi.live and pi.inbox are committed documents carried without adaptation.
  return {
    live: frame?.view.docs["pi.live"] as Readonly<DurableLiveState> | undefined,
    inbox: frame?.view.docs["pi.inbox"] as Readonly<DurableInboxState> | undefined,
  };
}

function helperHelper(
  helper: NonNullable<ReturnType<typeof conversationAssignment>>,
  parentRunId: string,
  depth: 1 | 2,
): NonNullable<Thread["helper"]> {
  const report = helper.reports.at(-1)?.value;
  return {
    parentRunId,
    ...(/^[a-z][a-z0-9-]{0,40}$/u.test(helper.role.name) ? { role: helper.role.name } : {}),
    assignment: { ownerRequest: helper.task, task: helper.task },
    access: helper.role.access,
    depth,
    state: helper.status,
    ...(report ? { report } : {}),
  };
}

function jsonText(text: string) {
  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const helperReportInputSchema = z.object({
  origin: z.literal("helper"),
  thread: z.string(),
  report: z.object({
    status: z.enum(["done", "blocked", "needs_decision", "needs_owner"]),
    answer: z.string(),
    evidence: z.array(z.string()).optional(),
    tab: z.string().optional(),
    url: z.string().optional(),
  }),
});

/** Whether a user message's text is a helper's report, which the runtime delivers. */
export function isHelperReportText(text: string) {
  return helperReportInputSchema.safeParse(jsonText(text)).success;
}

/** The text a run is streaming, from its live state. */
export function liveText(live: DurableLiveState | undefined) {
  const partial = live?.generation?.message;
  return partial ? partsText(partial.content) : "";
}

/**
 * Whether the run is writing words to the owner: the message its model is still generating has
 * text. The words show once the message is saved; until then only that it is writing does.
 */
export function liveWriting(live: DurableLiveState | undefined) {
  return Boolean(live?.run) && liveText(live).trim() !== "";
}

/**
 * A report reads as it always has in the conversation that started the helper: who sent it, how
 * it ended, what it found, and where its tab is.
 */
function helperReportText(
  title: string,
  id: string,
  report: z.infer<typeof helperReportInputSchema>["report"],
  tab?: string,
) {
  const evidence = report.evidence?.length
    ? `\nEvidence:\n${report.evidence.map((line) => `- ${line}`).join("\n")}`
    : "";
  const waiting = report.status === "needs_decision" || report.status === "needs_owner";
  const where = report.url ? ` at ${report.url}` : "";
  let held = "";
  if (tab && waiting)
    held = `\nIt holds tab ${tab}${where} while it waits; stopping it gives the tab back to you.`;
  else if (tab)
    held = `\nIt left off in tab ${tab}${where}, which is yours again: carry on there with the browser tools, or hand it to another helper with thread_start's tab.`;
  const next = waiting
    ? `\nIt is waiting for your reply: answer with thread_message to ${id}, or stop it with thread_stop.`
    : "";
  return `[Report from helper "${title}" (${id}), status ${report.status}]\n${report.answer}${evidence}${held}${next}\n${OWNER_NEWS}`;
}

const OWNER_NEWS =
  "Tell the owner only what they need to know or do now. If this report needs nothing from them, deal with the helper and end your turn without a message to the owner.";

const HELPER_TOOLS = new Set([
  "thread_start",
  "thread_wait",
  "thread_message",
  "thread_stop",
  "threads_list",
]);

/**
 * The model knows a helper by its durable thread id and the owner's devices by its thread id, so
 * the helper tools' inputs and results name helpers by thread id.
 */
export function helperThreadIds(frame?: ConversationFrame) {
  const helpers = new Map(
    frame
      ? conversationChildren(frame).map((child) => [
          child.id,
          {
            title: child.title,
            threadId: durableThreadId({
              conversationKey: frame.identity.conversationKey,
              conversationId: child.childConversationId,
            }),
            conversationId: child.childConversationId,
          },
        ])
      : [],
  );
  const ids = new Map([...helpers].map(([id, helper]) => [id, helper.threadId]));
  const swap = (value: z.core.util.JSONType): z.core.util.JSONType => {
    if (typeof value === "string") return ids.get(value) ?? value;
    if (Array.isArray(value)) return value.map(swap);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, swap(item)]));
    return value;
  };
  const rename = (tool: string, value: z.core.util.JSONType) =>
    ids.size && HELPER_TOOLS.has(tool) ? swap(value) : value;
  return {
    rename,
    /** A helper's report as it reads in the conversation that started it. */
    report(text: string) {
      const parsed = helperReportInputSchema.safeParse(jsonText(text));
      if (!parsed.success) return undefined;
      const { thread, report } = parsed.data;
      const helper = helpers.get(thread);
      const title = helper?.title ?? "A helper";
      const id = helper?.threadId ?? thread;
      const tab =
        report.tab && helper ? helperTabId(helper.conversationId, report.tab) : report.tab;
      return {
        label: `Report from ${title}`,
        content: helperReportText(title, id, report, tab),
      };
    },
    renameText(tool: string, text: string) {
      const value = ids.size && HELPER_TOOLS.has(tool) ? jsonText(text) : undefined;
      return value === undefined ? text : JSON.stringify(swap(value));
    },
  };
}

/** How the helper tools' inputs, results and reports name helpers; see `helperThreadIds`. */
export type HelperIds = ReturnType<typeof helperThreadIds>;

/** What projecting a stretch of a conversation's entries reads besides the entries themselves. */
export type EntryScope = {
  threadId: string;
  /** The files each user entry carried, by entry. */
  references: AttachmentMap;
  /** Quiet's and the owner's reactions on one model message, by `entry:message`. */
  reactionsOn(key: string): { author: string; emoji: string }[];
  helperIds: HelperIds;
  /** The request id a device sent the user entry as, when it is known. */
  alias(entry: number): string | undefined;
  runIdFor(entry: number): string;
};

/** What one stretch of entries hands the stretch after it. */
export type EntryCarry = {
  /** The time of the latest message, which a message without its own time takes. */
  clock: number;
  /** Cards the owner was asked that wait for their answer, by the tool task that waits. */
  waiting: ReadonlyMap<number, Approval>;
  /** Every approval recorded so far, the latest record of each. */
  approvals: readonly Approval[];
  /** How many tokens Quiet's context held after its latest model request, when one reported it. */
  contextTokens?: number;
};

/** Projects `entries`, in order, into the snapshot's records; see `projectConversation`. */
export function projectEntries(
  entries: readonly DurableEntry[],
  scope: EntryScope,
  carry: EntryCarry,
) {
  const { references, reactionsOn, helperIds, runIdFor } = scope;
  const messages: Message[] = [];
  // The refused sends the owner has sent from their row, by the row's entry id.
  const refusedSent = new Set<number>();
  for (const entry of entries) {
    if (entry.kind !== "quiet.refused-send-sent") continue;
    const sent = refusedSendSentSchema.safeParse(entry.data);
    if (sent.success) refusedSent.add(sent.data.refused);
  }
  const messageEntries = new Map<string, number>();
  const attachments: Attachment[] = [];
  const approvals: Approval[] = [...carry.approvals];
  const runs = new Map<number, Run>();
  const runEnds = new Map<number, { stopReason?: string; error?: string }>();
  /** The generation tasks that answered each run, and their model calls, by run entry. */
  const runTasks = new Map<number, Set<number>>();
  const runCalls = new Map<number, ModelCall[]>();
  let runEntry: number | undefined;
  /** What the current run last told the owner with message_user. */
  let runOutreach: string | undefined;
  let clock = carry.clock;
  let contextTokens = carry.contextTokens;
  /** The latest compaction's sizes, until a model request after it measures the context. */
  let compacted: NonNullable<Message["compaction"]> | undefined;
  const message = (
    entry: DurableEntry,
    index: number,
    fields: Omit<Message, "id" | "threadId" | "attachments" | "createdAt"> &
      Partial<Pick<Message, "id" | "attachments">>,
    at?: number,
  ) => {
    if (at !== undefined) clock = at;
    const record: Message = {
      ...fields,
      id: fields.id ?? `entry:${entry.id}:${index}`,
      threadId: scope.threadId,
      attachments: fields.attachments ?? [],
      createdAt: clock,
      sequence: entry.id * 1000 + index,
    };
    // A model message's reactions show on its text or tool result.
    let reactionKey: string | undefined;
    if (entry.kind === "pi.assistant" && fields.kind === "text")
      reactionKey = `${entry.id}:${Math.floor(index / PARTS_PER_MODEL_MESSAGE)}`;
    else if (
      (entry.kind === "pi.user" && fields.kind === "text") ||
      entry.kind === "pi.tool-result"
    )
      reactionKey = `${entry.id}:${index}`;
    const reactions = reactionKey === undefined ? [] : reactionsOn(reactionKey);
    if (reactions.length) record.reactions = reactions;
    if (runEntry !== undefined) record.runId = runIdFor(runEntry);
    messages.push(record);
    messageEntries.set(record.id, entry.id);
    const run = runEntry === undefined ? undefined : runs.get(runEntry);
    if (run) run.updatedAt = Math.max(run.updatedAt, clock);
  };

  /** Cards the owner was asked, by the tool task that waits for the answer. */
  const waiting = new Map(carry.waiting);
  const decided = (entry: DurableEntry, card: Approval, at: number, index = 0) => {
    const owner = card.policy?.source === "owner";
    message(
      entry,
      index,
      {
        id: `approval:${card.id}:${card.status}`,
        role: "system",
        kind: "approval",
        content: `${card.status === "approved" ? "Approved" : "Denied"}: ${card.title}\n${card.detail}`,
        origin: owner
          ? { actor: "human", trigger: "composer", triggerId: card.id }
          : { actor: "quiet", trigger: "internal", triggerId: card.id },
      },
      at,
    );
  };

  // A failed reply that a Quiet failure notice explains shows the notice instead of the raw error,
  // and an attempt that failed or was cut off gives way to the attempt the turn made after it.
  const explained = new Set<number>();
  const superseded = new Set<number>();
  let failedReply: number | undefined;
  let unfinished: number | undefined;
  for (const entry of entries) {
    if (entry.kind === "pi.assistant") {
      if (unfinished !== undefined) superseded.add(unfinished);
      const stops = (entry.model ?? []).map(
        (raw) => assistantMessageSchema.safeParse(raw).data?.stopReason,
      );
      failedReply = stops.includes("error") ? entry.id : undefined;
      unfinished = stops.some((stop) => stop === "error" || stop === "aborted")
        ? entry.id
        : undefined;
    } else if (isRunBoundary(entry)) {
      failedReply = undefined;
      unfinished = undefined;
    } else if (
      entry.kind === "quiet.notice" &&
      failedReply !== undefined &&
      noticeSchema.safeParse(entry.data).data?.failure
    )
      explained.add(failedReply);
  }

  for (const entry of entries) {
    if (entry.kind === "quiet.todo-opening") {
      const opening = userMessageSchema.safeParse(entry.model?.[0]).data;
      runEntry = entry.id;
      runOutreach = undefined;
      const at = opening?.timestamp ?? clock;
      clock = at;
      runs.set(entry.id, {
        id: runIdFor(entry.id),
        threadId: scope.threadId,
        attempt: 1,
        status: "completed",
        trigger: "user",
        promptMessageId: entryMessageKey(entry.id),
        partialContent: "",
        startedAt: at,
        createdAt: at,
        updatedAt: at,
      });
    } else if (entry.kind === RELAYED_ANSWER_ENTRY) {
      // The owner's answer to T3 Code's question, which asked Quiet nothing: their own words, in
      // the turn they arrived in.
      const user = userMessageSchema.safeParse(entry.model?.[0]).data;
      const answer = user && parseAnswerContent(user.content);
      if (!user || !answer) continue;
      message(entry, 0, { role: "user", kind: "text", content: answer.text }, user.timestamp);
    } else if (entry.kind === "pi.user") {
      if (!isInput(entry)) continue;
      runEntry = entry.id;
      runOutreach = undefined;
      const opening = userMessageSchema.safeParse(entry.model?.[0]).data;
      if (opening && deliveryInputSchema.safeParse(jsonText(partsText(opening.content))).success) {
        const at = opening.timestamp ?? clock;
        clock = at;
        runs.set(entry.id, {
          id: runIdFor(entry.id),
          threadId: scope.threadId,
          attempt: 1,
          status: "completed",
          trigger: "agent",
          promptMessageId: entryMessageKey(entry.id),
          partialContent: "",
          startedAt: at,
          createdAt: at,
          updatedAt: at,
        });
        continue;
      }
      for (const [index, raw] of (entry.model ?? []).entries()) {
        const user = userMessageSchema.safeParse(raw);
        if (!user.success) continue;
        const files = index === 0 ? (references[entry.id] ?? []) : [];
        for (const file of files)
          attachments.push({
            id: file.attachmentId,
            name: file.name,
            mediaType: file.mediaType,
            size: file.byteLength,
            sha256: file.sha256,
            createdAt: user.data.timestamp ?? clock,
          });
        const alias = scope.alias(entry.id);
        // An answer shows the owner's own words, not the question-naming text Quiet reads.
        const answer = parseAnswerContent(user.data.content);
        const text = answer ? answer.text : partsText(user.data.content);
        const report = helperIds.report(text);
        message(
          entry,
          index,
          {
            id: alias && index === 0 ? `message:${alias}` : undefined,
            role: "user",
            kind: "text",
            ...(report
              ? {
                  content: report.content,
                  origin: { actor: "agent", trigger: "internal", label: report.label },
                }
              : ownerAnswer(text)),
            attachments: files.map((file) => file.attachmentId),
          },
          user.data.timestamp,
        );
        if (index === 0) {
          const at = user.data.timestamp ?? clock;
          runs.set(entry.id, {
            id: runIdFor(entry.id),
            threadId: scope.threadId,
            attempt: 1,
            status: "completed",
            trigger: report ? "agent" : "user",
            promptMessageId: messages.at(-1)!.id,
            partialContent: "",
            startedAt: at,
            createdAt: at,
            updatedAt: at,
          });
        }
      }
    } else if (entry.kind === "pi.assistant") {
      // Every request measures the context, including attempts the chat does not show.
      for (const raw of entry.model ?? []) {
        const usage = assistantMessageSchema.safeParse(raw).data?.usage;
        const request = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
        if (!usage || request === 0) continue;
        if (compacted) compacted.tokensAfter = request;
        compacted = undefined;
        contextTokens = request + usage.output;
      }
      if (superseded.has(entry.id)) continue;
      for (const [index, raw] of (entry.model ?? []).entries()) {
        const assistant = assistantMessageSchema.safeParse(raw);
        if (!assistant.success) continue;
        const at = assistant.data.timestamp;
        if (runEntry !== undefined) {
          const tasks = runTasks.get(runEntry) ?? new Set<number>();
          if (entry.byTaskId !== undefined) tasks.add(entry.byTaskId);
          runTasks.set(runEntry, tasks);
          const call = modelCall(assistant.data);
          if (call) runCalls.set(runEntry, [...(runCalls.get(runEntry) ?? []), call]);
        }
        let part = 0;
        const thinking = assistant.data.content
          .flatMap((item) => {
            const parsed = thinkingPartSchema.safeParse(item);
            return parsed.success ? [parsed.data.thinking] : [];
          })
          .join("");
        if (thinking.trim())
          message(
            entry,
            index * PARTS_PER_MODEL_MESSAGE + part++,
            { role: "assistant", kind: "thinking", content: thinking },
            at,
          );
        const text = partsText(assistant.data.content);
        // A failure its notice explains reads as a reply that was cut off, followed by the notice.
        const failed = assistant.data.stopReason === "error" && !explained.has(entry.id);
        const stopped =
          assistant.data.stopReason === "aborted" ||
          (assistant.data.stopReason === "error" && explained.has(entry.id));
        // A final answer that repeats the run's message to the owner is not shown twice.
        if (!failed && text.trim() && text.trim() === runOutreach?.trim()) part++;
        else if (text.trim() || (failed && assistant.data.errorMessage))
          message(
            entry,
            index * PARTS_PER_MODEL_MESSAGE + part++,
            {
              role: "assistant",
              kind: "text",
              content: text.trim() ? text : (assistant.data.errorMessage ?? ""),
              ...(failed ? { isError: true } : {}),
              ...(stopped ? { interrupted: true } : {}),
            },
            at,
          );
        for (const item of assistant.data.content) {
          const call = toolCallPartSchema.safeParse(item);
          if (!call.success) continue;
          message(
            entry,
            index * PARTS_PER_MODEL_MESSAGE + part++,
            {
              role: "assistant",
              kind: "tool-start",
              content: "",
              toolCallId: call.data.id,
              toolName: call.data.name,
              ...(call.data.arguments === undefined
                ? {}
                : { toolInput: helperIds.rename(call.data.name, call.data.arguments) }),
            },
            at,
          );
        }
        if (runEntry !== undefined)
          runEnds.set(runEntry, {
            stopReason: assistant.data.stopReason,
            error: assistant.data.errorMessage,
          });
      }
    } else if (entry.kind === "pi.tool-result") {
      for (const [index, raw] of (entry.model ?? []).entries()) {
        const result = toolResultSchema.safeParse(raw);
        if (!result.success) continue;
        const browser = toolDetailsSchema.safeParse(result.data.details).data?.browser;
        // A card the owner was asked is answered once its tool finishes: by its result.
        const asked = entry.byTaskId === undefined ? undefined : waiting.get(entry.byTaskId);
        if (asked) {
          waiting.delete(entry.byTaskId!);
          const at = result.data.timestamp ?? clock;
          let status: Approval["status"] = "approved";
          if (result.data.isError)
            status = asked.expiresAt !== undefined && at >= asked.expiresAt ? "expired" : "denied";
          const index = approvals.findIndex(({ id }) => id === asked.id);
          const resolved: Approval = { ...asked, status, resolvedAt: at };
          if (index >= 0) approvals[index] = resolved;
          if (status !== "expired") decided(entry, resolved, at, -1);
        }
        message(
          entry,
          index,
          {
            role: "tool",
            kind: "tool-end",
            content: helperIds.renameText(result.data.toolName, partsText(result.data.content)),
            toolCallId: result.data.toolCallId,
            toolName: result.data.toolName,
            isError: result.data.isError === true,
            ...(browser ? { browser } : {}),
          },
          result.data.timestamp,
        );
      }
    } else if (entry.kind === "quiet.owner-message") {
      const owner = ownerMessageSchema.safeParse(entry.data);
      const delivered = owner.data?.delivered;
      const refused = owner.data?.refusedSend;
      // A report delivered from elsewhere is its sender's, so it shows as an event of its own.
      if (owner.success && delivered)
        message(
          entry,
          0,
          {
            role: "system",
            kind: "text",
            content: owner.data.content,
            delivered,
            ...(refused
              ? {
                  refusedSend: {
                    entryId: entry.id,
                    threadId: refused.threadId,
                    title: refused.title,
                    state: refusedSent.has(entry.id) ? ("sent" as const) : ("ready" as const),
                  },
                }
              : {}),
            ...(delivered.mode === "wake" ? { outreach: true as const } : {}),
            ...(owner.data.provenance ? { provenance: owner.data.provenance } : {}),
          },
          owner.data.createdAt,
        );
      else if (owner.success) runOutreach = owner.data.content;
      if (owner.success && !delivered)
        message(
          entry,
          0,
          {
            role: "assistant",
            kind: "text",
            content: owner.data.content,
            outreach: true,
            origin: {
              actor: owner.data.author === "runtime" ? "agent" : "quiet",
              trigger: "internal",
              ...(owner.data.label ? { label: owner.data.label } : {}),
            },
            ...(owner.data.provenance ? { provenance: owner.data.provenance } : {}),
            ...(owner.data.cards?.length ? { cards: owner.data.cards } : {}),
          },
          owner.data.createdAt,
        );
    } else if (entry.kind === "quiet.thread-message-audit") {
      // A message this thread sent that landed (granted, approved or held silent) shows as a line.
      const audit = threadMessageAuditSchema.safeParse(entry.data);
      if (
        audit.success &&
        audit.data.decision !== "refused" &&
        audit.data.mode !== undefined &&
        audit.data.sender.kind === "thread" &&
        audit.data.targetThread
      )
        message(
          entry,
          0,
          { role: "system", kind: "text", content: "", sentTo: audit.data.targetThread },
          audit.data.at,
        );
    } else if (entry.kind === "quiet.notice") {
      const notice = noticeSchema.safeParse(entry.data);
      if (notice.success)
        message(
          entry,
          0,
          {
            role: "system",
            kind: "text",
            content: notice.data.content,
            ...(notice.data.failure ? { isError: true } : {}),
          },
          notice.data.createdAt,
        );
      const ended = runEntry === undefined ? undefined : runEnds.get(runEntry);
      if (notice.success && notice.data.failure && ended?.stopReason === "error")
        ended.error = notice.data.content;
    } else if (entry.kind === "quiet.memory-update") {
      const update = memoryUpdateEntrySchema.safeParse(entry.data);
      if (update.success) {
        const { createdAt, ...memoryUpdate } = update.data;
        // No text, so nothing reads it as a reply, a notice or a legacy "Memory updated" line.
        message(entry, 0, { role: "system", kind: "text", content: "", memoryUpdate }, createdAt);
      }
    } else if (entry.kind === "pi.compaction") {
      const summary = userMessageSchema.safeParse(entry.model?.[0]).data;
      if (summary) {
        const text = partsText(summary.content);
        compacted = contextTokens === undefined ? {} : { tokensBefore: contextTokens };
        message(
          entry,
          0,
          {
            role: "system",
            kind: "text",
            content: contextCompactionText(
              (COMPACTION_SUMMARY.exec(text)?.groups?.summary?.trim() ?? text).replace(
                COMPACTION_OWNER_LEDGER,
                "",
              ),
            ),
            compaction: compacted,
          },
          summary.timestamp,
        );
      }
    } else if (entry.kind === "quiet.steering-acknowledgement") {
      const acknowledgement = acknowledgementSchema.safeParse(entry.data);
      if (acknowledgement.success)
        message(
          entry,
          0,
          { role: "assistant", kind: "text", content: acknowledgement.data.summary },
          acknowledgement.data.createdAt,
        );
    } else if (entry.kind === "quiet.browser-notice") {
      const notice = browserNoticeSchema.safeParse(entry.data);
      if (notice.success) {
        const { actor, tab, title, createdAt } = notice.data;
        const label =
          actor === "human" ? "You took over the browser tab" : "Quiet took back the browser tab";
        message(
          entry,
          0,
          {
            role: "system",
            kind: "text",
            content: `${label}${title ? ` "${title}"` : ""}.`,
            origin: { actor, trigger: "internal", triggerId: tab, label },
          },
          createdAt,
        );
      }
    } else if (entry.kind === "quiet.approval-decision") {
      const decision = decisionSchema.safeParse(entry.data);
      if (!decision.success) continue;
      const card = decision.data.value.card;
      const runId = runEntry === undefined ? card.runId : runIdFor(runEntry);
      // A card is recorded when it is asked and again when it ends; the latest record wins.
      const known = approvals.findIndex(({ id }) => id === card.id);
      if (known >= 0) approvals.splice(known, 1);
      approvals.push({ ...card, runId });
      if (card.status === "pending" && entry.byTaskId !== undefined)
        waiting.set(entry.byTaskId, { ...card, runId });
      if (card.status === "approved" || card.status === "denied")
        decided(entry, card, card.resolvedAt ?? card.createdAt);
    }
  }

  return {
    messages,
    messageEntries,
    attachments,
    approvals,
    runs,
    runEnds,
    runTasks,
    runCalls,
    carry: { clock, waiting, approvals, contextTokens } satisfies EntryCarry,
  };
}

/** The conversation's entries in order, from its history and frame, without what a rewind took out. */
export function conversationEntries(input: ProjectionInput) {
  const byId = new Map<number, DurableEntry>();
  for (const entry of input.history?.items ?? []) byId.set(entry.id, entry);
  for (const entry of input.frame?.view.entries ?? []) byId.set(entry.id, entry);
  const rewound = rewoundEntryIds(byId.values());
  return [...byId.values()]
    .filter(
      (entry) =>
        entry.conversationId === input.summary.conversationId &&
        !rewound.has(entry.id) &&
        entry.kind !== REWIND_ENTRY,
    )
    .sort((a, b) => a.id - b.id);
}

/** Quiet's and the owner's reactions, by `entry:message`, as the frame carries them. */
export function conversationReactions(frame: ConversationFrame | undefined) {
  const document = frame ? reactionsDocument(frame) : undefined;
  return reactionsSchema.safeParse(document).data;
}

function reactionsDocument(frame: ConversationFrame) {
  return Object.hasOwn(frame.documents, "quiet.reactions")
    ? frame.documents["quiet.reactions"]
    : frame.view.docs["quiet.reactions"];
}

/** How the conversation's working run stands: waiting for the owner, or running. */
export function runWaiting(frame: ConversationFrame) {
  const { live } = liveState(frame);
  if (conversationCards(frame).length) return "waiting-approval" as const;
  return runningAskWaits(live).length ? ("waiting-input" as const) : ("running" as const);
}

/** The records one conversation's frame and loaded history show, in the snapshot's shapes. */
export function projectConversation(input: ProjectionInput): ConversationProjection {
  const { summary, frame } = input;
  const threadId = durableThreadId(summary);
  const { live, inbox } = liveState(frame);
  const entries = conversationEntries(input);
  const references = { ...input.history?.attachments, ...frame?.attachments };
  const asks = askRecords(entries, live, inbox);
  // Quiet's and the owner's reactions, by entry and model message.
  const reacted = conversationReactions(frame);
  const reactionsOn = (key: string) => [
    ...(reacted?.owner?.[key] ? [{ author: "user", emoji: reacted.owner[key] }] : []),
    ...(reacted?.messages[key] ? [{ author: "assistant", emoji: reacted.messages[key] }] : []),
  ];
  const helperIds = helperThreadIds(frame);

  const learnedAliases = new Map<number, string>();
  const aliases = new Map(input.aliases);
  const lastUser = entries.findLast(isInput);
  const lastRunBoundary = entries.findLast(isRunBoundary);
  const liveRequest = live?.run?.inputs
    .map((submission) => input.submissions?.get(submission))
    .find((request) => request !== undefined);
  if (lastUser && liveRequest && !aliases.has(lastUser.id)) {
    aliases.set(lastUser.id, liveRequest);
    learnedAliases.set(lastUser.id, liveRequest);
  }
  const runIdFor = (userEntry: number) => aliases.get(userEntry) ?? `run:${userEntry}`;

  const {
    messages,
    messageEntries,
    attachments,
    approvals,
    runs,
    runEnds,
    runTasks,
    runCalls,
    carry: { clock },
  } = projectEntries(
    entries,
    {
      threadId,
      references,
      reactionsOn,
      helperIds,
      alias: (entry) => aliases.get(entry),
      runIdFor,
    },
    { clock: summary.last_message_at ?? 0, waiting: new Map(), approvals: [] },
  );

  const latest = lastRunBoundary ? runs.get(lastRunBoundary.id) : undefined;
  const pendingApprovals = frame ? conversationCards(frame) : [];
  const waitingAsks = [...asks.values()].filter(({ ask }) => ask.waiting).length;
  for (const [entryId, run] of runs) {
    const end = runEnds.get(entryId);
    if (run === latest && live?.run && frame) {
      run.status = runWaiting(frame);
      continue;
    }
    if (end?.stopReason === "error") {
      run.status = "failed";
      if (end.error) run.error = end.error;
      run.stopReason = "error";
    } else if (end?.stopReason === "aborted") {
      run.status = "cancelled";
      run.stopReason = "cancelled";
    } else run.stopReason = "final";
  }
  // What the runtime recorded about each run, for Developer options.
  const recorded = runRecordsSchema.safeParse(
    frame
      ? (frame.documents["quiet.run-records"] ?? frame.view.docs["quiet.run-records"])
      : undefined,
  ).data?.runs;
  for (const [entryId, run] of runs) {
    const calls = runCalls.get(entryId);
    if (calls?.length) run.modelCalls = calls;
    const found = [
      recorded?.[`entry:${entryId}`],
      ...[...(runTasks.get(entryId) ?? [])].map((id) => recorded?.[`task:${id}`]),
    ].filter((record) => record !== undefined);
    if (!found.length) continue;
    const sum = (count: (record: (typeof found)[number]) => number | undefined) =>
      found.reduce((total, record) => total + (count(record) ?? 0), 0);
    const reviewerFallbacks: NonNullable<Run["counts"]>["reviewerFallbacks"] = {};
    for (const record of found)
      // SAFETY: the record schema keys reviewerFallbacks by fallback cause.
      for (const [cause, count] of Object.entries(record.reviewerFallbacks ?? {}) as [
        keyof typeof reviewerFallbacks,
        number,
      ][])
        reviewerFallbacks[cause] = (reviewerFallbacks[cause] ?? 0) + count;
    run.counts = {
      reviewerDenials: sum((record) => record.reviewerDenials),
      reviewerFallbacks,
      continuationNudges: sum((record) => record.continuationNudges),
      modelRetries: sum((record) => record.modelRetries),
    };
    const window = found.find((record) => record.contextWindow)?.contextWindow;
    run.context = {
      ...(window ? { contextWindow: window } : {}),
      compactions: new Set(found.flatMap((record) => record.compactions ?? [])).size,
      // Each request sends the whole history again, so the latest says what the run left out.
      droppedToolHistoryCharacters:
        found.findLast((record) => record.droppedToolHistoryCharacters !== undefined)
          ?.droppedToolHistoryCharacters ?? 0,
    };
    const fallback = found.findLast((record) => record.modelFallback)?.modelFallback;
    if (fallback) run.modelFallback = fallback;
    const configuration = found.findLast((record) => record.configuration)?.configuration;
    if (configuration) run.configuration = configuration;
    const stopped = found.findLast((record) => record.stopReason)?.stopReason;
    if (stopped && run.status !== "running") run.stopReason = stopped;
    // Background and scheduled work reaches the owner only by message_user (#279).
    if (
      found.some((record) => record.background) &&
      ["completed", "failed", "cancelled"].includes(run.status)
    )
      run.delivery = found.some((record) => record.delivered) ? "delivered" : "silent";
  }
  const currentRunId = latest?.id ?? "run";

  const approvalTargets = new Map<string, { taskId: number; actionDigest?: string }>();
  for (const card of pendingApprovals) {
    const { documentId: _documentId, taskId, ...approval } = card;
    approvalTargets.set(card.id, { taskId, actionDigest: card.policy?.actionDigest });
    const index = approvals.findIndex(({ id }) => id === card.id);
    const record = { ...approval, runId: currentRunId };
    if (index < 0) approvals.push(record);
    else approvals[index] = record;
  }
  const connectOffers: ConnectOffer[] = frame
    ? conversationConnectionOffers(frame).map((offer) => ({
        id: offer.offerId,
        threadId,
        runId: currentRunId,
        toolCallId: offer.toolCallId,
        integration: offer.integration,
        name: offer.name,
        description: offer.description,
        reason: offer.reason,
        status: "pending" as const,
        createdAt: clock,
      }))
    : [];

  const thread = threadRecord(summary);
  const startedFrom = conversationStartedFrom(frame);
  if (startedFrom) thread.startedFrom = startedFrom;
  const firstAt = messages[0]?.createdAt;
  if (firstAt !== undefined) thread.createdAt = Math.min(firstAt, thread.createdAt || firstAt);
  thread.updatedAt = Math.max(thread.updatedAt, clock);
  if (frame) {
    const agent = conversationAgent(frame);
    if (agent?.cwd) thread.workspace = agent.cwd;
    if (agent?.model) thread.model = `${agent.model.provider}/${agent.model.modelId}`;
    if (agent?.thinkingLevel) thread.reasoning = agent.thinkingLevel;
    const goal = conversationGoal(frame);
    if (goal) thread.goal = goal;
    // Each note names the reply it refers to by its durable message; show it as that reply's text.
    const feedback = conversationFeedback(frame).map(({ messageId, ...note }) => {
      const reply = messages.find((item) => {
        const position = messagePosition(item.id);
        return (
          item.role === "assistant" &&
          item.kind === "text" &&
          position !== undefined &&
          `${position.entryId}:${position.messageIndex}` === messageId
        );
      });
      return reply ? { ...note, messageId: reply.id } : note;
    });
    if (feedback.length) thread.feedback = feedback;
    else delete thread.feedback;
    const pendingAttachments =
      pendingAttachmentsSchema.safeParse(frame.documents["quiet.input-attachments"]).data?.inputs ??
      [];
    const queued = (inbox?.items ?? []).flatMap((item) => {
      if (item.mode === "write") return [];
      const files =
        pendingAttachments.find((input) => input.submissionId === item.id)?.references ?? [];
      for (const file of files)
        if (!attachments.some((attachment) => attachment.id === file.attachmentId))
          attachments.push({
            id: file.attachmentId,
            name: file.name,
            mediaType: file.mediaType,
            size: file.byteLength,
            sha256: file.sha256,
            createdAt: clock,
          });
      // An answer shows the owner's own words; the ask it names is what the queue keeps as `answering`.
      const answer = parseAnswerContent(item.content);
      let text: string;
      if (answer) text = answer.text;
      else if (typeof item.content === "string") text = item.content;
      else text = partsText(item.content);
      // A helper's report is delivered by the runtime, not sent by the owner.
      const report = helperIds.report(text);
      return [
        {
          runId: input.submissions?.get(item.id) ?? `submission:${item.id}`,
          messageId: `message:${input.submissions?.get(item.id) ?? `submission:${item.id}`}`,
          content: report?.content ?? text,
          attachments: files.map((file) => file.attachmentId),
          ...(report
            ? {
                origin: {
                  actor: "agent" as const,
                  trigger: "internal" as const,
                  label: report.label,
                },
              }
            : {}),
          ...(answer ? { answering: answer.ask } : {}),
          ...(item.mode === "steer" ? { steerInto: currentRunId } : {}),
          createdAt: clock,
        },
      ];
    });
    if (queued.length)
      thread.inbox = queued.filter(
        ({ content, attachments }) => content.length > 0 || attachments.length > 0,
      );
    const attention = conversationAttention(frame, input.history, waitingAsks);
    thread.activity = {
      ...thread.activity!,
      attention: {
        approvals: pendingApprovals.length,
        questions: waitingAsks,
        unreadOutreach: attention.unread ? 1 : 0,
        // Reading through this message tells Quiet the owner saw the outreach.
        ...(attention.unread
          ? { latestOutreachId: entryMessageKey(attention.latestOutreachEntryId) }
          : {}),
      },
      ...(latest
        ? {
            run: {
              id: latest.id,
              status: latest.status,
              startedAt: latest.startedAt ?? latest.createdAt,
              updatedAt: latest.updatedAt,
            },
          }
        : {}),
    };
  }

  // Quiet's own specialized work, such as titling the conversation, is not a helper.
  const children: Thread[] = frame
    ? conversationChildren(frame)
        .filter((child) => child.purpose === undefined)
        .map((child) => {
          const childThread = threadRecord({
            ...summary,
            conversationId: routeConversationId(child.childConversationId),
            metadata: { title: child.title, archived: false },
            message_count: 0,
            started_by: undefined,
          });
          childThread.sourceId = threadId;
          childThread.helper = { ...helperHelper(child, currentRunId, 1), tabs: child.tabs };
          return childThread;
        })
    : [];
  // A helper opened at its own address knows its parent from its own assignment.
  const assignment = frame ? conversationAssignment(frame) : undefined;
  if (assignment && assignment.purpose === undefined) {
    thread.title = assignment.title;
    thread.sourceId = durableThreadId({
      conversationKey: summary.conversationKey,
      conversationId: assignment.parentConversationId,
    });
    thread.helper = helperHelper(
      assignment,
      `task:${assignment.coordinatorTaskId}`,
      assignment.parentConversationId === ROOT_CONVERSATION_ID ? 1 : 2,
    );
  }

  return {
    thread,
    children,
    messages,
    runs: [...runs.values()],
    approvals,
    connectOffers,
    attachments,
    approvalTargets,
    learnedAliases,
    messageEntries,
  };
}

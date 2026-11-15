import type { DurableEntry, DurableLiveState } from "@quietlabs/durable-conversation/contracts";
import type { QuietClientApproval } from "@quietlabs/contract";
import type {
  ChatItem,
  ChatPlanStep,
  StepDetail,
  TurnWorkLog,
} from "@quietlabs/contract/conversation-view";
import { z } from "zod";
import {
  latestThreadRun,
  threadChatMessages,
  terminalRunStatus,
} from "../snapshot/thread-messages";
import { createQuietToolStatusResolver } from "../snapshot/tool-status";
import { conversationLevels } from "../transcript/levels";
import { isOutreachEntry } from "../conversation/attention";
import { answeringOf, type AskRecord } from "../conversation/asks";
import type { AttachmentMap } from "../conversation/frame";
import {
  BROWSER_CONTINUATION_PREFIX,
  isHelperReportText,
  liveWriting,
  projectEntries,
  type EntryCarry,
  type HelperIds,
} from "../conversation/projection";

/**
 * A conversation's view is computed one owner turn at a time. A turn starts with a message the
 * owner sent and runs until their next one; everything Quiet did in between, including the runs
 * helper reports and handed-back tabs started, belongs to it. Nothing in the chat spans two
 * turns, so a finished turn's items, work logs and step details only change when something it
 * shows does: a reaction, an answer to one of its asks, a helper it names being renamed.
 */

const textPartSchema = z.object({ type: z.literal("text"), text: z.string() });
const userSchema = z.object({
  role: z.literal("user"),
  content: z.union([
    z.string(),
    z
      .array(z.looseObject({ type: z.string() }))
      .transform((parts) =>
        parts.flatMap((part) => textPartSchema.safeParse(part).data?.text ?? []).join(""),
      ),
  ]),
});
const continuationSchema = z.object({ continuation: z.literal(true) });

function userText(entry: DurableEntry) {
  return userSchema.safeParse(entry.model?.[0]).data?.content;
}

/** Input someone sent, rather than the runtime's own prompt to keep a run going. */
function isInput(entry: DurableEntry) {
  return entry.kind === "pi.user" && !continuationSchema.safeParse(entry.data).success;
}

function isRunBoundary(entry: DurableEntry) {
  return isInput(entry) || entry.kind === "quiet.todo-opening";
}

/**
 * Whether `entry` starts a turn: owner input or a hidden todo opening. A helper's report and the
 * browser telling Quiet the owner handed a tab back start runs, but the chat folds those into the
 * work they continue, so they stay in the turn they arrive in.
 */
export function startsTurn(entry: DurableEntry) {
  if (!isRunBoundary(entry)) return false;
  if (entry.kind === "quiet.todo-opening") return true;
  const text = userText(entry) ?? "";
  return !text.startsWith(BROWSER_CONTINUATION_PREFIX) && !isHelperReportText(text);
}

/** Splits a conversation's entries, in order, into its turns. */
export function splitTurns(entries: readonly DurableEntry[]) {
  const turns: DurableEntry[][] = [];
  for (const entry of entries) {
    const current = turns.at(-1);
    if (!current || startsTurn(entry)) turns.push([entry]);
    else current.push(entry);
  }
  return turns;
}

const HELPER_TOOLS = new Set([
  "thread_start",
  "thread_wait",
  "thread_message",
  "thread_stop",
  "threads_list",
]);
const toolCallSchema = z.object({
  role: z.literal("assistant"),
  content: z.array(z.looseObject({ type: z.string(), name: z.string().optional() })),
});
const toolResultSchema = z.object({ role: z.literal("toolResult"), toolName: z.string() });

/** Whether a turn names helpers, whose titles and thread ids then show in it. */
export function turnNamesHelpers(entries: readonly DurableEntry[]) {
  return entries.some((entry) =>
    (entry.model ?? []).some((message) => {
      const call = toolCallSchema.safeParse(message).data;
      if (call)
        return call.content.some(
          (part) => part.type === "toolCall" && HELPER_TOOLS.has(part.name ?? ""),
        );
      const result = toolResultSchema.safeParse(message).data;
      if (result) return HELPER_TOOLS.has(result.toolName);
      return entry.kind === "pi.user" && isHelperReportText(userText(entry) ?? "");
    }),
  );
}

/** Quiet's and the owner's reactions, by `entry:message`, as the conversation records them. */
export type ConversationReactions = {
  messages: Readonly<Record<string, string>>;
  owner?: Readonly<Record<string, string>>;
};

/** The reactions on messages of entries `first` through `last`. */
export function reactionsWithin(
  reactions: ConversationReactions | undefined,
  first: number,
  last: number,
): ConversationReactions {
  const within = (record: Readonly<Record<string, string>> | undefined) =>
    Object.fromEntries(
      Object.entries(record ?? {}).filter(([key]) => {
        const entry = Number(key.split(":")[0]);
        return entry >= first && entry <= last;
      }),
    );
  return { messages: within(reactions?.messages), owner: within(reactions?.owner) };
}

export type ApprovalStanding = QuietClientApproval["status"];

/** What a turn's projection reads besides its entries. */
export type TurnContext = {
  threadId: string;
  /** The files the turn's user entries carried, by entry. */
  references: AttachmentMap;
  /** The conversation's asks by id; see `askRecords`. */
  asks: ReadonlyMap<string, AskRecord>;
  reactions?: ConversationReactions;
  helperIds: HelperIds;
  /** What the turn before it handed on. */
  carry: TurnCarry;
  /** For the conversation's last turn, its live state: the run it works on and what it writes. */
  live?: DurableLiveState;
  /** The turn is the conversation's latest, whose last message lists the files it changed. */
  last?: boolean;
  /** The command that sent each of the owner's inputs, by entry. */
  requests?: ReadonlyMap<number, string>;
};

/** What one turn hands the next, as it is kept between projections. */
export type TurnCarry = {
  clock: number;
  /** The helpers started so far, by thread, with their titles. */
  helpers: [string, string][];
  waiting: [number, EntryCarry["approvals"][number]][];
  approvals: EntryCarry["approvals"][number][];
  contextTokens?: number;
};

export const FIRST_TURN_CARRY: TurnCarry = { clock: 0, helpers: [], waiting: [], approvals: [] };

/** One turn at the three levels the screens show, and what it hands the next turn. */
export type ConversationTurn = {
  /** The turn's first entry, which names it. */
  start: number;
  /** Its last entry. */
  end: number;
  items: ChatItem[];
  /** The work log behind each of its work lines, in order. */
  logs: TurnWorkLog[];
  /** The disclosures of each of its steps that has some. */
  details: StepDetail[];
  /** The plan steps its latest `plan` call left; undefined when it made none. */
  plan?: ChatPlanStep[];
  /** The run its latest input started, while that run still works. */
  run?: { id: string; startedAt: number };
  /** The newest message background work sent the owner in it, by its entry. */
  outreach?: number;
  /** How the approvals it recorded stand, by approval. */
  approvals: Record<string, ApprovalStanding>;
  /** The item each connect offer it made shows under, by the offer's tool call. */
  offers: Record<string, string>;
  /** Its messages of the owner and Quiet with text, as their model records hold them. */
  messageCount: number;
  /** It changed files, which its last message lists while it is the latest turn. */
  edits: boolean;
  carry: TurnCarry;
};

/**
 * How many messages of the owner and Quiet with text the entries hold: each message of Quiet to
 * the owner, and each user or assistant model message that says something.
 */
function modelMessageCount(entries: readonly DurableEntry[]) {
  let count = 0;
  for (const entry of entries) {
    if (entry.kind === "quiet.owner-message") {
      count++;
      continue;
    }
    for (const message of entry.model ?? []) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      const text = Array.isArray(message.content)
        ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        : message.content;
      if (text.trim()) count++;
    }
  }
  return count;
}

/** Projects one turn's entries, in order, at the three levels the screens show. */
export function projectTurn(
  entries: readonly DurableEntry[],
  context: TurnContext,
): ConversationTurn {
  const { threadId, live } = context;
  const reactionsOn = (key: string) => [
    ...(context.reactions?.owner?.[key]
      ? [{ author: "user", emoji: context.reactions.owner[key] }]
      : []),
    ...(context.reactions?.messages[key]
      ? [{ author: "assistant", emoji: context.reactions.messages[key] }]
      : []),
  ];
  const projected = projectEntries(
    entries,
    {
      threadId,
      references: context.references,
      reactionsOn,
      helperIds: context.helperIds,
      alias: () => undefined,
      runIdFor: (entry) => `run:${entry}`,
    },
    {
      clock: context.carry.clock,
      waiting: new Map(context.carry.waiting),
      approvals: context.carry.approvals,
      contextTokens: context.carry.contextTokens,
    },
  );
  const carried = new Set(context.carry.approvals);
  const lastBoundary = entries.findLast(isRunBoundary);
  for (const [entryId, run] of projected.runs) {
    if (entryId === lastBoundary?.id && live?.run) {
      run.status = "running";
      continue;
    }
    const end = projected.runEnds.get(entryId);
    if (end?.stopReason === "error") run.status = "failed";
    else if (end?.stopReason === "aborted") run.status = "cancelled";
  }
  const records = {
    messages: projected.messages,
    runs: [...projected.runs.values()],
    approvals: projected.approvals,
    attachments: projected.attachments,
  };
  const run = latestThreadRun(records, threadId);
  const working = run && !terminalRunStatus(run.status) ? run : undefined;
  const messages = threadChatMessages(
    records,
    threadId,
    createQuietToolStatusResolver(records, threadId),
  );
  const helpers = new Map(context.carry.helpers);
  const levels = conversationLevels(messages, {
    running: Boolean(working),
    writing: Boolean(working) && liveWriting(live),
    helperTitles: helpers,
    stoppedRuns: new Set(
      records.runs.flatMap((candidate) => (candidate.status === "cancelled" ? [candidate.id] : [])),
    ),
    showsChangedFiles: context.last === true,
    asks: context.asks,
  });
  // The ask each of the owner's answers names, by the input's entry.
  const answered = new Map(
    entries.flatMap((entry) => {
      const answer = answeringOf(entry);
      return answer ? [[Number(entry.id), answer.ask] as const] : [];
    }),
  );
  for (const item of levels.items) {
    if (item.kind !== "owner") continue;
    const entry = projected.messageEntries.get(item.key);
    if (entry === undefined) continue;
    const request = context.requests?.get(entry);
    if (request) item.request = request;
    const started = projected.runs.get(entry);
    if (started) item.run = started.id;
    const ask = answered.get(entry);
    if (ask) item.answering = ask;
  }
  const logs: TurnWorkLog[] = [];
  const details: StepDetail[] = [];
  for (const item of levels.items) {
    if (item.kind !== "work") continue;
    const log = levels.worklog(item.key);
    if (!log) continue;
    logs.push(log);
    for (const step of log.steps) {
      const detail = step.more ? levels.step(item.key, step.key) : undefined;
      if (detail) details.push(detail);
    }
  }
  return {
    start: entries[0]?.id ?? 0,
    end: entries.at(-1)?.id ?? 0,
    items: levels.items,
    logs,
    details,
    plan: levels.plan,
    run: working && { id: working.id, startedAt: working.startedAt ?? working.createdAt },
    outreach: entries.findLast(isOutreachEntry)?.id,
    offers: Object.fromEntries(levels.offers),
    messageCount: modelMessageCount(entries),
    edits: levels.items.some(
      (item) => (item.kind === "owner" || item.kind === "reply") && Boolean(item.files?.length),
    ),
    approvals: Object.fromEntries(
      projected.approvals
        .filter((approval) => !carried.has(approval))
        .map((approval) => [approval.id, approval.status]),
    ),
    carry: {
      clock: projected.carry.clock,
      helpers: [...new Map([...helpers, ...levels.helperTitles])],
      waiting: [...projected.carry.waiting],
      // A settled approval is not recorded again, so only those still asked go on.
      approvals: projected.carry.approvals.filter(({ status }) => status === "pending"),
      contextTokens: projected.carry.contextTokens,
    },
  };
}

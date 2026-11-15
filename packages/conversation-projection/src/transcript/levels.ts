import type {
  ChatAttachment,
  ChatItem,
  ChatScreenshot,
  ChatPlanStep,
  StepDetail,
  TurnWorkLog,
  WorkStep,
} from "@quietlabs/contract/conversation-view";
import { quietAttachmentId } from "../messages/attachment-path";
import { quietAskInputSchema } from "@quietlabs/contract";
import type { AskRecord } from "../conversation/asks";
import {
  chatTimelineRows,
  workLineStatus,
  workLineTitle,
  workRowRun,
  type ChatTimelineRow,
  type ChatWorkRow,
} from "./chat-timeline";
import { browserMilestones, type BrowserMilestone } from "./browser-evidence";
import { anchorConnectOffers } from "./connect-offer-anchors";
import { contextCompactionSummary, isRuntimeNotice } from "../messages/presentation";
import {
  messageAttachmentDetailSchema,
  messageText,
  type ChatMessage,
  type MessageAttachment,
} from "../messages/messages";
import {
  projectQuietTranscript,
  recordedTranscriptPlanSteps,
  stripGeneratedImageEchoes,
} from "./transcript";
import type { QuietTranscriptEntry } from "./types";
import {
  startedHelperTitles,
  workLogFailures,
  workLogStepCount,
  type WorkLogRow,
} from "./work-log";
import { entryTimestamp } from "./work-timeline";

/** The three levels of one conversation, as its screens show them. */
export type ConversationLevels = {
  items: ChatItem[];
  /** The task list the latest `plan` call left; undefined when nothing called it. */
  plan?: ChatPlanStep[];
  /** The steps behind the work line `turn`. */
  worklog(turn: string): TurnWorkLog | undefined;
  step(turn: string, step: string): StepDetail | undefined;
  /** The helpers these messages started, by thread, with their titles. */
  helperTitles: ReadonlyMap<string, string>;
  /** The item each connect offer these messages made shows under, by its tool call. */
  offers: ReadonlyMap<string, string>;
};

/**
 * Lays chat messages out at the three levels the screens show: the chat's items, each work line's
 * steps, and each step's disclosures. `running` is whether the conversation's run still works.
 */
export function conversationLevels(
  messages: ChatMessage[],
  options: {
    running: boolean;
    /** The run is writing a message to the owner, which shows once it is saved. */
    writing?: boolean;
    /** Helpers started before these messages, by thread, with their titles. */
    helperTitles?: ReadonlyMap<string, string>;
    /** Runs the owner stopped. */
    stoppedRuns?: ReadonlySet<string>;
    /**
     * Whether the files these messages changed show under their last one; the conversation
     * shows them for its latest turn only. Shown by default once the run is done.
     */
    showsChangedFiles?: boolean;
    /** Whether actions the approval policy allowed by itself show; they do by default. */
    showPolicyApprovals?: boolean;
    /** The asks the messages ask, by ask id: an `ask_user` call's id, or an owner message's. */
    asks?: ReadonlyMap<string, AskRecord>;
  },
): ConversationLevels {
  const transcript = projectQuietTranscript(messages, {
    settled: !options.running && options.showsChangedFiles !== false,
    groupActivities: false,
    showPolicyApprovals: options.showPolicyApprovals ?? true,
  });
  const { entries } = transcript;
  const rows = chatTimelineRows(entries, options.running, options.helperTitles, options.writing);
  const turns = new Map<string, ChatWorkRow>();
  const items: ChatItem[] = [];
  for (const row of rows) {
    const item = chatItem(
      row,
      entries,
      options.stoppedRuns ?? new Set(),
      options.asks ?? new Map(),
    );
    if (!item) continue;
    if (row.kind === "work") turns.set(row.key, row);
    items.push(item);
  }
  const logs = new Map<string, { log: TurnWorkLog; rows: Map<string, WorkLogRow> }>();
  const turn = (key: string) => {
    const known = logs.get(key);
    if (known) return known;
    const row = turns.get(key);
    if (!row) return undefined;
    const steps = new Map(row.rows.map((step) => [stepKey(step.key, entries), step]));
    const built = { log: turnWorkLog(row, entries), rows: steps };
    logs.set(key, built);
    return built;
  };
  // Where each connect offer a call made shows: under the last item of its exchange.
  const offers = new Map<string, string>();
  const calls = entries.flatMap((entry) =>
    entry.tools.flatMap((block) =>
      (block.kind === "activity" ? block.views.map((view) => view.call) : [block.call]).flatMap(
        (call) => (call.name === "integration_connect" && call.id ? [call.id] : []),
      ),
    ),
  );
  for (const [key, anchored] of anchorConnectOffers(
    rows,
    entries,
    calls.map((id) => ({ offerId: id, toolCallId: id })),
  ))
    for (const offer of anchored) offers.set(offer.offerId, key);
  return {
    items,
    offers,
    plan: recordedTranscriptPlanSteps(messages),
    helperTitles: startedHelperTitles(entries),
    worklog: (key) => turn(key)?.log,
    step(key, step) {
      const row = turn(key)?.rows.get(step);
      return row ? { turn: key, step, disclosures: disclosures(row) } : undefined;
    },
  };
}

type EventItem = Extract<ChatItem, { kind: "event" }>;

function chatItem(
  row: ChatTimelineRow,
  entries: QuietTranscriptEntry[],
  stopped: ReadonlySet<string>,
  asks: ReadonlyMap<string, AskRecord>,
): ChatItem | undefined {
  if (row.kind === "divider")
    return { kind: "divider", key: row.key, label: row.label, at: row.at, thread: row.thread };
  if (row.kind === "work") return workItem(row, entries, stopped);
  const { entry } = row;
  const { message } = entry;
  const at = entryTimestamp(entry);
  const text = messageText(message);
  const reactions = messageReactions(message);
  if (message.role === "user") {
    const presentation = entry.userPresentation;
    if (presentation?.kind === "hidden") return undefined;
    if (presentation?.kind === "process")
      return {
        kind: "event",
        key: row.key,
        label: presentation.headline,
        text: presentation.detail || undefined,
        at,
        event: "process",
        ...reactions,
      };
    if (presentation?.kind === "agent")
      return {
        kind: "event",
        key: row.key,
        label: `From ${presentation.sender}`,
        text: presentation.body,
        at,
        event: "agent",
        sender: presentation.sender,
        ...reactions,
      };
    if (presentation?.kind === "quiet") {
      const authorship = message.authorship;
      return {
        kind: "event",
        key: row.key,
        label: presentation.triggerLabel || presentation.sender,
        text: presentation.body,
        at,
        event: "start",
        sender: presentation.sender,
        start: {
          reason:
            presentation.triggerLabel ||
            (authorship?.trigger === "cron" ? "Scheduled run" : presentation.sender),
          source: authorship?.trigger_id,
        },
        attachments: some((message.attachments ?? []).flatMap(chatAttachment)),
        ...reactions,
      };
    }
    return {
      kind: "owner",
      key: row.key,
      text,
      at,
      attachments: some((message.attachments ?? []).flatMap(chatAttachment)),
      files: some(entry.changedFiles),
      ...reactions,
    };
  }
  if (message.role === "assistant") {
    if (entry.replyToAgent)
      return {
        kind: "event",
        key: row.key,
        label: `From ${entry.replyToAgent}`,
        text,
        at,
        event: "reply",
        sender: entry.replyToAgent,
      };
    if (isRuntimeNotice(message))
      return {
        kind: "notice",
        key: row.key,
        text,
        tone: "alert",
        label: message.authorship?.trigger_label,
        at,
      };
    // An ask_user call is the message it asks with, answerable once its result names the ask; an
    // owner message may carry the ask itself.
    const call = entry.tools.flatMap((block) => (block.kind === "ask" ? [block.call] : []))[0];
    const asked = call
      ? [...asks.values()].find((record) => record.callId === call.id)
      : asks.get(message.message_id ?? "");
    const askedMessage = call ? quietAskInputSchema.safeParse(call.args).data?.message : undefined;
    return {
      kind: "reply",
      key: row.key,
      text: askedMessage ?? stripGeneratedImageEchoes(text, entry.generatedImagePaths),
      at,
      run: message.run_id,
      cards: some(message.cards ?? []),
      ui: some(message.ui ?? []),
      ask: asked?.ask,
      files: some(entry.changedFiles),
      failed: message.is_error ? true : undefined,
      ...reactions,
    };
  }
  if (message.memory_update)
    return { kind: "memory-update", key: row.key, at, ...message.memory_update };
  // What this thread sent to another thread shows as a process line that opens the target.
  if (message.sentTo)
    return {
      kind: "event",
      key: row.key,
      label: `Sent to ${message.sentTo.title}`,
      at,
      event: "process",
      thread: message.sentTo.threadId,
    };
  // A schedule run's report: a silent one shows collapsed, one that woke the thread shows open.
  if (message.delivered) {
    const { delivered } = message;
    const wake = delivered.mode === "wake";
    // A message from a chat names the chat, and opens it.
    if (delivered.kind === "thread") {
      const item: EventItem = {
        kind: "event",
        key: row.key,
        label: `From ${delivered.sender}`,
        text,
        at,
        event: "agent",
        delivery: wake ? "wake" : "silent",
        sender: delivered.sender,
        thread: delivered.id,
      };
      if (delivered.sentToChats) item.sentToChats = true;
      return item;
    }
    // A silent report names its sender: a schedule's ran, and other senders' added something.
    const scheduled = delivered.kind === "schedule";
    const refused = message.refusedSend;
    let label: string;
    if (wake || refused) label = `Report from ${delivered.sender}`;
    else if (scheduled) label = `${delivered.sender} ran`;
    else label = `${delivered.sender} added this`;
    const item: EventItem = {
      kind: "event",
      key: row.key,
      label,
      text,
      at,
      event: "report",
      delivery: wake ? "wake" : "silent",
      sender: delivered.sender,
    };
    if (refused) {
      item.send = {
        entryId: refused.entryId,
        threadId: refused.threadId,
        title: refused.title,
        state: refused.state === "sent" ? "sent" : "ready",
      };
    }
    if (delivered.sentToChats) item.sentToChats = true;
    return item;
  }
  const summary = contextCompactionSummary(message);
  if (summary !== undefined)
    return { kind: "compaction", key: row.key, summary, ...message.compaction, at };
  return {
    kind: "notice",
    key: row.key,
    text,
    tone: message.is_error ? "error" : undefined,
    at,
  };
}

function workItem(
  row: ChatWorkRow,
  entries: QuietTranscriptEntry[],
  stopped: ReadonlySet<string>,
): ChatItem {
  const run = workRowRun(row, entries);
  const screenshot = row.running
    ? browserMilestones(
        row.parts.flatMap(({ index, scope }) =>
          scope === "reasoning" ? [] : (entries[index]?.tools ?? []),
        ),
      ).at(-1)
    : undefined;
  return {
    kind: "work",
    key: row.key,
    title: workLineTitle(row),
    status: workLineStatus(row),
    running: row.running,
    failed: row.failed,
    steps: workLogStepCount(row.rows),
    failures: workLogFailures(row.rows),
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    marker: row.marker,
    run,
    screenshot: screenshot && chatScreenshot(screenshot),
    stopped: run !== undefined && stopped.has(run) ? true : undefined,
  };
}

function turnWorkLog(row: ChatWorkRow, entries: QuietTranscriptEntry[]): TurnWorkLog {
  return {
    turn: row.key,
    request: row.request,
    title: workLineTitle(row),
    running: row.running,
    failed: row.failed,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    steps: row.rows.map((step) => workStep(step, entries)),
  };
}

function workStep(row: WorkLogRow, entries: QuietTranscriptEntry[]): WorkStep {
  return {
    key: stepKey(row.key, entries),
    kind: row.kind,
    title: row.title,
    running: row.running ? true : undefined,
    detail: row.detail || undefined,
    meta: row.meta || undefined,
    factualKind: row.factualKind,
    at: row.at,
    thread: row.thread,
    recovered: row.recovered ? true : undefined,
    screenshot: row.screenshot && chatScreenshot(row.screenshot),
    recording: row.recording,
    networkLog: row.networkLog,
    helpers: some(
      (row.helpers ?? []).map((helper) => ({
        thread: helper.thread,
        title: helper.title,
        status: helper.status,
        statusLabel: helper.statusLabel,
        result: helper.result,
      })),
    ),
    more: some(row.disclosures.map(({ label }) => label)),
  };
}

function disclosures(row: WorkLogRow): StepDetail["disclosures"] {
  return row.disclosures.map(({ label, sections }) => ({
    label,
    sections: sections.map((section) => ({
      title: section.title,
      text: section.text,
      monospaced: section.monospaced ? true : undefined,
    })),
  }));
}

/**
 * A work log row's key names the transcript entry it came from by position, which moves as the
 * conversation loads; the step's key names it by its message instead.
 */
function stepKey(key: string, entries: QuietTranscriptEntry[]) {
  const [position, ...rest] = key.split(":");
  const id = entries[Number(position)]?.message.message_id;
  return id === undefined ? key : [id, ...rest].join(":");
}

function chatScreenshot(milestone: BrowserMilestone): ChatScreenshot {
  return { artifactId: milestone.artifactId, title: milestone.title, url: milestone.url };
}

/** An attachment the owner sent, by the id Quiet keeps it under or the path it was sent from. */
function chatAttachment(value: MessageAttachment): ChatAttachment[] {
  const detail = messageAttachmentDetailSchema.safeParse(value);
  if (!detail.success) return [];
  const { path, name, mime, size, is_image: image } = detail.data;
  const id = (path && quietAttachmentId(path)) ?? path ?? detail.data.uri;
  if (!id) return [];
  return [
    {
      id,
      name: name ?? id.split("/").at(-1) ?? id,
      mediaType: mime ?? (image ? "image/*" : "application/octet-stream"),
      size: size ?? 0,
    },
  ];
}

/** A list the wire leaves out when it is empty. */
function some<Value>(values: Value[]) {
  return values.length ? values : undefined;
}

/** Quiet's reaction to a message and the owner's own. */
function messageReactions(message: ChatMessage) {
  return {
    quietReaction: message.reactions?.findLast(
      ({ author }) => !author || author === "assistant" || author === "agent",
    )?.emoji,
    ownerReaction: message.reactions?.findLast(({ author }) => author === "user")?.emoji,
  };
}

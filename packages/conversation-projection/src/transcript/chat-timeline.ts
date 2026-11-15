import { messageText } from "../messages/messages";
import { stripGeneratedImageEchoes, toolRenderKind } from "./transcript";
import type { NormalizedToolCall, QuietToolBlock, QuietTranscriptEntry } from "./types";
import {
  helperTurnMarker,
  isOwnerSteer,
  isWorkLogEvent,
  workLogRows,
  workLogWakeThread,
  workLogFailed,
  workLogShowsInChat,
  workLogHeadline,
  workLogStatus,
  workLogWakeLabel,
  type WorkLogRow,
  type WorkPart,
} from "./work-log";
import { entryTimestamp } from "./work-timeline";

export type { WorkPart, WorkPartScope } from "./work-log";

/**
 * A chat row: something a person or Quiet said, a divider for an event that woke Quiet up, or
 * one stretch of work. A message that speaks keeps its text in the chat; the reasoning that led
 * to it belongs to the work before it and its tool calls to the work after it. Text Quiet wrote
 * beside its tool calls narrates the work, so it folds into the work line as its status.
 */
export type ChatTimelineRow =
  | { kind: "message"; key: string; index: number; entry: QuietTranscriptEntry }
  | { kind: "divider"; key: string; label: string; at?: number; thread?: string }
  | {
      kind: "work";
      key: string;
      running: boolean;
      /** The running work is writing a message to the owner that is not saved yet. */
      writing?: boolean;
      /** What the owner asked for in the turn this work belongs to. */
      request?: string;
      /** What the work was for once done; see `workLogHeadline`. */
      title: string;
      failed: boolean;
      startedAt?: number;
      endedAt?: number;
      parts: WorkPart[];
      rows: WorkLogRow[];
      /**
       * A turn a helper's report started that ended without a word to the owner. Clients show
       * this small line in place of the work line; it still opens the log.
       */
      marker?: string;
    };
export type ChatWorkRow = Extract<ChatTimelineRow, { kind: "work" }>;

/** Tool calls whose output the owner reads in the chat rather than in the work log. */
export function isChatToolCall(call: NormalizedToolCall) {
  const kind = toolRenderKind(call);
  return kind === "ask" || kind === "image";
}

function blockCalls(block: QuietToolBlock) {
  return block.kind === "activity" ? block.views.map((view) => view.call) : [block.call];
}

function hasReasoning(entry: QuietTranscriptEntry) {
  return Boolean(entry.message.reasoning?.trim() || entry.message.reasoning_details?.trim());
}

function hasAsk(entry: QuietTranscriptEntry) {
  return entry.tools.some((block) => block.kind === "ask");
}

function hasWorkTools(entry: QuietTranscriptEntry) {
  return entry.tools.some((block) =>
    blockCalls(block).some((call) => !isChatToolCall(call) && toolRenderKind(call) !== "silent"),
  );
}

function speaks(entry: QuietTranscriptEntry) {
  const { message } = entry;
  return Boolean(
    stripGeneratedImageEchoes(messageText(message), entry.generatedImagePaths).trim() ||
    message.attachments?.length ||
    message.reactions?.length ||
    entry.generatedImagePaths.length ||
    entry.tools.some((block) => blockCalls(block).some(isChatToolCall)),
  );
}

/**
 * Text Quiet wrote beside its tool calls (#275): status for the work line, not a message. Quiet
 * stores what a model streamed before its calls as a message of its own, so text also narrates
 * when the next thing its run does is work rather than say something. Only Quiet's own words
 * narrate: a message it posted on purpose, such as `message_user`, carries an origin.
 */
function narrates(entries: readonly QuietTranscriptEntry[], index: number) {
  const entry = entries[index]!;
  const { message } = entry;
  if (message.role !== "assistant" || message.authorship || !messageText(message).trim())
    return false;
  if (
    message.attachments?.length ||
    message.reactions?.length ||
    entry.generatedImagePaths.length ||
    entry.tools.some((block) => blockCalls(block).some(isChatToolCall))
  )
    return false;
  if (hasWorkTools(entry)) return true;
  for (const next of entries.slice(index + 1)) {
    if (next.message.run_id !== message.run_id) return false;
    // What Quiet says before it asks is the status of the work that leads to the ask.
    if (next.message.role === "assistant" && (hasWorkTools(next) || hasAsk(next))) return true;
    if (next.message.role === "assistant" && !speaks(next)) continue;
    if (isWorkLog(next, false)) continue;
    return false;
  }
  return false;
}

/** Approval and reviewer notes are part of the work; steers and slash commands are not. */
function isWorkLog(entry: QuietTranscriptEntry, activeTurn: boolean) {
  if (entry.message.role !== "system" || entry.message.reactions?.length) return false;
  const text = messageText(entry.message);
  // A request still waiting on the owner stays in the chat until the run moves on.
  return (
    /^(Approved|Denied|Expired):/.test(text) ||
    text.startsWith("review:") ||
    (!activeTurn && text.startsWith("Approval requested:"))
  );
}

function entryKey(entry: QuietTranscriptEntry, index: number) {
  return (
    entry.message.message_id ??
    `message-${entry.rawIndex}-${entry.message.timestamp ?? entry.message._ts ?? index}`
  );
}

function requestText(entry: QuietTranscriptEntry | undefined) {
  if (!entry) return undefined;
  const presentation = entry.userPresentation;
  const text =
    presentation?.kind === "quiet" || presentation?.kind === "agent"
      ? presentation.body
      : messageText(entry.message);
  return text.replace(/\s+/g, " ").trim() || undefined;
}

/**
 * Lays a transcript out as a chat: what people and Quiet say stays as messages, and each
 * stretch of work between two of them collapses into one work row. `writing` is whether the run
 * is writing a message that is not saved yet, which its running work row says until it is.
 */
export function chatTimelineRows(
  entries: QuietTranscriptEntry[],
  running: boolean,
  helperTitles?: ReadonlyMap<string, string>,
  writing = false,
): ChatTimelineRow[] {
  const rows: ChatTimelineRow[] = [];
  const lastTurnStart = entries.findLastIndex(
    (entry) => entry.message.role === "user" && !isWorkLogEvent(entry) && !isOwnerSteer(entry),
  );
  let request: QuietTranscriptEntry | undefined;
  let open:
    | { after?: string; parts: WorkPart[]; startedAt?: number; wake?: QuietTranscriptEntry }
    | undefined;
  /** An owner steer the next stretch opens with, so its work log says the owner replied. */
  let steer: WorkPart | undefined;

  /** Ends the open stretch; a live one shows even before its first real step. */
  function close(next?: QuietTranscriptEntry, live = false) {
    if (!open) return;
    const work = open;
    open = undefined;
    const logged = workLogRows(entries, work.parts, helperTitles);
    const shown = live
      ? logged.length || work.parts.some(({ index }) => hasReasoning(entries[index]!))
      : workLogShowsInChat(logged);
    if (!shown) {
      // A steer only acknowledged so far waits for the work that follows it.
      const owner = work.parts.find(({ index }) => isOwnerSteer(entries[index]!));
      if (owner) steer ??= owner;
      return;
    }
    const lastPart = work.parts.at(-1);
    // A turn a report woke that ended without speaking to the owner folds into one line.
    const marker =
      !live && work.wake && next?.message.role !== "assistant"
        ? helperTurnMarker(work.wake, logged)
        : undefined;
    if (marker && rows.at(-1)?.kind === "divider") rows.pop();
    const row: ChatWorkRow = {
      kind: "work",
      key: `work:${work.after ?? "start"}`,
      running: false,
      request: requestText(request),
      title: workLogHeadline(logged, false),
      failed: workLogFailed(logged),
      startedAt: work.startedAt,
      endedAt:
        entryTimestamp(next) ?? (lastPart ? entryTimestamp(entries[lastPart.index]) : undefined),
      parts: work.parts,
      rows: logged,
    };
    if (marker) row.marker = marker;
    rows.push(row);
  }

  function add(part: WorkPart) {
    if (!open) {
      open = {
        after: rows.at(-1)?.key,
        parts: steer ? [steer] : [],
        startedAt: entryTimestamp(entries[part.index - 1]) ?? entryTimestamp(entries[part.index]),
      };
      steer = undefined;
    }
    open.parts.push(part);
  }

  entries.forEach((entry, index) => {
    const role = entry.message.role;
    const activeTurn = running && index >= lastTurnStart;
    if (isWorkLogEvent(entry)) {
      const wake = workLogWakeLabel(entry);
      const run = entry.message.run_id;
      const previousRun = entries[index - 1]?.message.run_id;
      if (wake && run && previousRun && run !== previousRun) {
        close(entry);
        rows.push({
          kind: "divider",
          key: `divider:${entryKey(entry, index)}`,
          label: wake,
          at: entryTimestamp(entry),
          thread: workLogWakeThread(entry),
        });
        add({ index, scope: "all" });
        open!.wake = entry;
        return;
      }
      add({ index, scope: "all" });
      return;
    }
    if (
      (role === "assistant" && (!speaks(entry) || narrates(entries, index))) ||
      isWorkLog(entry, activeTurn)
    ) {
      add({ index, scope: "all" });
      return;
    }
    if (role === "assistant" && open && hasReasoning(entry))
      open.parts.push({ index, scope: "reasoning" });
    close(entry);
    if (isOwnerSteer(entry)) steer = { index, scope: "all" };
    else if (role === "user") request = entry;
    rows.push({ kind: "message", key: entryKey(entry, index), index, entry });
    if (role === "assistant" && hasWorkTools(entry)) add({ index, scope: "tools" });
  });

  const pending = open;
  close(undefined, running);
  const last = rows.at(-1);
  if (!running || !last) return rows;
  if (pending && last.kind === "work") {
    rows[rows.length - 1] = { ...last, running: true, writing, endedAt: undefined };
  } else if (
    pending ||
    writing ||
    (last.kind === "message" && last.entry.message.role === "user")
  ) {
    // The run has started but has nothing to show yet.
    rows.push({
      kind: "work",
      key: `work:${last.key}`,
      running: true,
      writing,
      request: requestText(request),
      title: "Thinking",
      failed: false,
      startedAt: entryTimestamp(entries.at(-1)),
      parts: pending?.parts ?? [],
      rows: pending ? workLogRows(entries, pending.parts, helperTitles) : [],
    });
  }
  return rows;
}

/** A work row's headline: what it is doing while it runs, what it did once done. */
/** The run a work line belongs to: the last run among its parts. */
export function workRowRun(row: ChatWorkRow, entries: readonly QuietTranscriptEntry[]) {
  return row.parts
    .map(({ index }) => entries[index]?.message.run_id)
    .findLast((runId) => runId !== undefined);
}

export function workLineTitle(row: ChatWorkRow) {
  if (!row.running) return row.title;
  return row.writing ? "Writing" : workLogHeadline(row.rows, true);
}

/** What a running work line is doing now; see `workLogStatus`. */
export function workLineStatus(row: ChatWorkRow) {
  if (!row.running) return undefined;
  return row.writing ? "Writing" : workLogStatus(row.rows);
}

const FENCE = /^\s{0,3}(`{3,}|~{3,}|\$\$)/;
const LIST_ITEM = /^\s{0,3}([-*+]|\d+[.)])\s/;
const HEADING = /^\s{0,3}#{1,6}\s/;
/** A CommonMark thematic break: three or more of one of `-`, `*`, `_`, spaces allowed between. */
const THEMATIC_BREAK = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
/** A setext heading underline, which a `---` line is when it sits right under paragraph text. */
const SETEXT_UNDERLINE = /^ {0,3}-+[ \t]*$/;
/** Blocks a setext underline cannot close: lists and quotes hold their own paragraphs. */
const CONTAINER = /^\s{0,3}(>|([-*+]|\d+[.)])(\s|$))/;

/** Stands between blocks where a thematic break was. */
const BREAK = Symbol("thematic break");

/** Whether a line is a thematic break rather than the underline of the paragraph above it. */
function isThematicBreak(line: string, block: readonly string[]) {
  if (!THEMATIC_BREAK.test(line)) return false;
  const previous = block.at(-1);
  const underlines =
    SETEXT_UNDERLINE.test(line) &&
    previous !== undefined &&
    !HEADING.test(previous) &&
    !CONTAINER.test(block[0]!) &&
    !FENCE.test(block[0]!);
  return !underlines;
}

/**
 * Splits an answer into the bubbles Quiet says it in: one per paragraph. Fenced blocks, lists,
 * and indented continuations stay whole, and a heading joins the block it introduces. Text
 * between two thematic breaks is a quoted document, such as an email draft, and stays in one
 * bubble; the breaks themselves are not shown, and a break without a partner only splits.
 */
export function splitChatBubbles(markdown: string): string[] {
  const blocks: (string | typeof BREAK)[] = [];
  let current: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      current.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      current.push(line);
      continue;
    }
    if (isThematicBreak(line, current)) {
      if (current.length) blocks.push(current.join("\n"));
      current = [];
      blocks.push(BREAK);
      continue;
    }
    if (line.trim()) {
      current.push(line);
      continue;
    }
    if (current.length) blocks.push(current.join("\n"));
    current = [];
  }
  if (current.length) blocks.push(current.join("\n"));

  const bubbles: string[] = [];
  let quoted: string[] | undefined;
  const add = (block: string) => {
    const previous = bubbles.at(-1);
    const continues =
      previous !== undefined &&
      (HEADING.test(previous.split("\n").at(-1)!) ||
        /^\s/.test(block) ||
        (LIST_ITEM.test(block) && LIST_ITEM.test(previous.split("\n").at(-1)!)));
    if (continues) bubbles[bubbles.length - 1] = `${previous}\n\n${block}`;
    else bubbles.push(block);
  };
  blocks.forEach((block, index) => {
    if (block === BREAK) {
      if (quoted) {
        if (quoted.length) add(quoted.join("\n\n"));
        quoted = undefined;
      } else if (blocks.indexOf(BREAK, index + 1) !== -1) quoted = [];
      return;
    }
    if (quoted) quoted.push(block);
    else add(block);
  });
  return bubbles.map((bubble) => bubble.trim()).filter(Boolean);
}

/** Block syntax, media, and directives need the full markdown renderer. */
const RICH_BLOCK =
  /^\s{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||`{3}|~{3}|\$\$)|^\s{4}|MEDIA:|!\[|<[a-z]/im;

/** Whether a bubble is prose with inline marks only, so it can size itself to its text. */
export function isPlainChatBubble(bubble: string) {
  return !RICH_BLOCK.test(bubble) && !bubble.split("\n").some((line) => THEMATIC_BREAK.test(line));
}

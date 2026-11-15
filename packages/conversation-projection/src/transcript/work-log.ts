import { toolEffect, type QuietToolEffect } from "@quietlabs/contract";
import type { BrowserNetworkLog, BrowserRecording } from "@quietlabs/contract/browser-evidence";
import { browserEvidenceOf, browserMilestoneOf, type BrowserMilestone } from "./browser-evidence";
import { messageText, type JsonValue } from "../messages/messages";
import { toolDisplayTitle, toolLabel, toolRenderKind } from "./transcript";
import type { NormalizedToolCall, QuietToolBlock, QuietTranscriptEntry } from "./types";
import {
  browserDetailsSchema,
  thrownMessage,
  threadStartResultSchema,
  threadWaitResultSchema,
  toolArgs,
  toolResult,
  toolResultBody,
  type BrowserDetails,
  type ToolArgs,
} from "./work-log-tools";
import { entryTimestamp } from "./work-timeline";

/**
 * How a row in the work log reads. An action changed something, a look only read, an owner row
 * is something the owner did, a helper row is news from a helper or a background process, a
 * failed row is an attempt that did not go through, and a note is what Quiet wrote beside its
 * tool calls, in its own words (#275).
 */
export type WorkLogRowKind = "action" | "look" | "owner" | "helper" | "failed" | "note";

/** Text kept out of the default view: raw arguments and results, a helper's brief or report. */
export type WorkLogDisclosure = {
  label: "Brief" | "Details" | "Report";
  sections: { title?: string; text: string; monospaced?: boolean }[];
};

export type WorkLogHelperStatus =
  | "blocked"
  | "done"
  | "needs_decision"
  | "needs_owner"
  | "running"
  | "stopped";

/** One helper's standing, as a card under the row where Quiet heard back from its helpers. */
export type WorkLogHelper = {
  thread: string;
  title: string;
  status: WorkLogHelperStatus;
  statusLabel: string;
  result?: string;
};

export type WorkLogRow = {
  key: string;
  kind: WorkLogRowKind;
  running: boolean;
  /** A plain sentence: past tense once done, present tense while running. */
  title: string;
  detail?: string;
  /** A quieter line under the detail, such as who allowed the step. */
  meta?: string;
  /**
   * What kind of action the step was, such as "Sent a message", from the tool itself rather than
   * the agent's words. Set when the agent labelled the step, so its label cannot hide the kind.
   */
  factualKind?: string;
  /** The owner's task this step served, in the agent's words; see `workLogHeadline`. */
  intent?: string;
  /** When the owner did something; clients show it as a time next to the detail. */
  at?: number;
  helpers?: WorkLogHelper[];
  /** The helper this row is about, so a client can show how it stands now. */
  thread?: string;
  /** The screenshot the browser saved at this step. */
  screenshot?: BrowserMilestone;
  /** The recording of the browser's last minute, saved at this step. */
  recording?: BrowserRecording;
  /** The network log the browser saved at this step. */
  networkLog?: BrowserNetworkLog;
  /**
   * A failed step that Quiet got through afterwards by using the same tool again. It stays in the
   * log as it happened, but does not make the whole stretch read as failed.
   */
  recovered?: boolean;
  disclosures: WorkLogDisclosure[];
};

/** Which part of an entry a stretch of work covers; see `chatTimelineRows`. */
export type WorkPartScope = "all" | "reasoning" | "tools";
export type WorkPart = { index: number; scope: WorkPartScope };

const REPORT_HEADER =
  /^\[Report from helper "(?<title>[^"]*)" \((?<thread>[^)]+)\), status (?<status>[a-z_]+)\]\n?/;
const RESUME_TAB = /returned browser tab (?<tab>\S+) to Quiet/;
const RECLAIM = /^Quiet took back the browser tab(?: "(?<title>.*)")?\.$/s;
const TAKEOVER = /^You took over the browser tab(?: "(?<title>.*)")?\.$/s;
const APPROVAL_LINE =
  /^(?<label>Approved|Denied|Expired|Denied because the run was cancelled): (?<title>[^\n]+)/;
const DETAILS_LIMIT = 20_000;
const HANDOFF_TITLE = "Handed off to a helper";
const BLOCKED_DETAIL = "Blocked by your policy";

/** Kinds that count as Quiet's steps; owner and helper news and Quiet's notes do not. */
const STEP_KINDS: ReadonlySet<WorkLogRowKind> = new Set(["action", "look", "failed"]);
const NOTE_LIMIT = 280;

/** State that carries from row to row inside one stretch of work. */
type Context = {
  entries: QuietTranscriptEntry[];
  parts: WorkPart[];
  seenPages: Set<string>;
  /** A hand-back happened and the next look is the first one after it. */
  lookAfterHandBack: boolean;
  helperTitles: Map<string, string>;
  /** Titles of helpers the owner's policy let start without asking. */
  policyAllowed: Set<string>;
  /** Quiet took a tab back in this stretch, so the notice that followed adds nothing. */
  reclaimed: boolean;
  /** Policy blocks whose failed call has not come up yet; that call takes over their row. */
  blocked: WorkLogRow[];
  /** Rows taken over by a later one. */
  dropped: Set<WorkLogRow>;
  /** Browser artifacts (screenshots, recordings, network logs) already shown in this stretch. */
  shown: Set<string>;
  /** The tool each step came from, to tell a retry from a different step. */
  tools: Map<WorkLogRow, string>;
};

/** Bookkeeping calls: automatic approvals, approval logs of memory writes, delivery tools. */
const SILENT_TOOLS = new Set([
  "policy_approved",
  "memory_updated",
  "skill_saved",
  "steering_acknowledge",
  // Its message is a bubble of its own in the chat.
  "message_user",
]);

/**
 * What a tool call does while it runs, in the words its work log row would use, such as
 * "Opening kayak.com". Without its result, a step reads without the page it happened on.
 */
export function runningStepTitle(name: string, args?: Record<string, JsonValue>) {
  const call: NormalizedToolCall = { name, completed: false, failed: false };
  if (args) call.args = args;
  return describe(call, undefined, {
    entries: [],
    parts: [],
    seenPages: new Set(),
    lookAfterHandBack: false,
    helperTitles: new Map(),
    policyAllowed: new Set(),
    reclaimed: false,
    blocked: [],
    dropped: new Set(),
    shown: new Set(),
    tools: new Map(),
  }).running;
}

/**
 * The title of each helper the entries started, by its thread. A wait or message can come a
 * stretch, or a turn, after the hand-off that named its helper.
 */
export function startedHelperTitles(entries: readonly QuietTranscriptEntry[]) {
  const titles = new Map<string, string>();
  for (const entry of entries) {
    for (const call of entryCalls(entry)) {
      if (call.name !== "thread_start") continue;
      const thread = toolResult(call, threadStartResultSchema)?.thread;
      const title = toolArgs(call).title?.trim();
      if (thread && title) titles.set(thread, title);
    }
  }
  return titles;
}

/**
 * The rows of one stretch of work, in order, with bookkeeping and repeat looks left out.
 * `helperTitles` names the helpers earlier turns started.
 */
export function workLogRows(
  entries: QuietTranscriptEntry[],
  parts: WorkPart[],
  helperTitles: ReadonlyMap<string, string> = new Map(),
): WorkLogRow[] {
  const context: Context = {
    entries,
    parts,
    seenPages: new Set(),
    lookAfterHandBack: false,
    helperTitles: new Map([...helperTitles, ...startedHelperTitles(entries)]),
    policyAllowed: new Set(),
    reclaimed: false,
    blocked: [],
    dropped: new Set(),
    shown: new Set(),
    tools: new Map(),
  };
  for (const { index } of parts) {
    for (const call of entryCalls(entries[index]!)) {
      if (call.name !== "policy_approved") continue;
      const title = /^Allow helper: (.+)$/.exec(toolArgs(call).title ?? "")?.[1];
      if (title) context.policyAllowed.add(title);
    }
  }
  const rows: WorkLogRow[] = [];
  let reasoning: string[] = [];
  parts.forEach((part, position) => {
    const entry = entries[part.index]!;
    const thought = [entry.message.reasoning, entry.message.reasoning_details]
      .map((text) => text?.trim())
      .filter((text): text is string => Boolean(text));
    if (part.scope !== "tools") reasoning.push(...thought);
    if (part.scope === "reasoning") return;
    const produced = entryRows(entry, part.scope, `${part.index}`, context, position);
    // A block logged right after the call it stopped folds into that call's row.
    const previous = rows.at(-1);
    if (
      produced.length === 1 &&
      context.blocked.at(-1) === produced[0] &&
      previous?.kind === "failed" &&
      previous.disclosures.length &&
      previous.detail !== BLOCKED_DETAIL
    ) {
      context.blocked.pop();
      previous.detail = BLOCKED_DETAIL;
      return;
    }
    const own =
      produced.find((logged) => STEP_KINDS.has(logged.kind)) ??
      produced.find((logged) => logged.kind === "note");
    if (own && reasoning.length) {
      addReasoning(own, reasoning);
      reasoning = [];
    }
    rows.push(...produced);
  });
  const kept = collapseRepeats(rows.filter((logged) => !context.dropped.has(logged)));
  markRecovered(kept, context.tools);
  const last =
    kept.findLast((logged) => STEP_KINDS.has(logged.kind)) ??
    kept.findLast((logged) => logged.kind === "note");
  if (reasoning.length && last) addReasoning(last, reasoning);
  return kept;
}

/** The same owner row several times in a row reads once, with how often it happened. */
function collapseRepeats(rows: WorkLogRow[]) {
  const collapsed: WorkLogRow[] = [];
  const counts = new Map<WorkLogRow, number>();
  for (const logged of rows) {
    const previous = collapsed.at(-1);
    if (
      previous &&
      logged.kind === "owner" &&
      previous.kind === "owner" &&
      previous.title === logged.title &&
      !logged.detail
    ) {
      counts.set(previous, (counts.get(previous) ?? 1) + 1);
      continue;
    }
    collapsed.push(logged);
  }
  return collapsed.map((logged) => {
    const count = counts.get(logged);
    return count && !logged.detail ? { ...logged, detail: `${count} times` } : logged;
  });
}

/** Marks failed steps that a later step by the same tool got through. */
function markRecovered(rows: WorkLogRow[], tools: ReadonlyMap<WorkLogRow, string>) {
  rows.forEach((logged, index) => {
    const tool = tools.get(logged);
    if (logged.kind !== "failed" || !tool) return;
    const retried = rows
      .slice(index + 1)
      .some((later) => later.kind !== "failed" && !later.running && tools.get(later) === tool);
    if (retried) logged.recovered = true;
  });
}

/**
 * Whether a finished stretch is worth a line in the chat: it did or read something, or Quiet
 * wrote something beside its calls that would otherwise be lost.
 */
export function workLogShowsInChat(rows: WorkLogRow[]) {
  return rows.some((row) => STEP_KINDS.has(row.kind) || row.kind === "note");
}

/**
 * The one-line summary of a stretch: what it is doing now while it runs, and once done, the last
 * thing it did (or read, when it did nothing else). Never a tool name.
 */
export function workLogSummary(rows: WorkLogRow[], running: boolean) {
  if (running)
    return rows.findLast((row) => row.kind !== "owner" && row.kind !== "note")?.title ?? "Thinking";
  const last = lastOwnStep(rows);
  if (last?.kind === "failed") return last.title;
  const handoffs = trailingHandoffs(rows);
  if (handoffs > 1) return `Started ${handoffs} threads`;
  return (
    rows.findLast((row) => row.kind === "action")?.title ??
    rows.findLast((row) => row.kind === "look")?.title ??
    rows.findLast((row) => row.kind === "failed")?.title ??
    "Thought"
  );
}

/**
 * A work line's title (#276): the owner's task the stretch served, as the agent named it in its
 * calls' `intent` (the latest when it served more than one), else the latest thing Quiet wrote
 * beside its calls (#275), else the template summary.
 */
export function workLogHeadline(rows: WorkLogRow[], running: boolean) {
  const intent = rows.findLast((row) => row.intent)?.intent;
  if (intent) return intent;
  const note = rows.findLast((row) => row.kind === "note");
  return (note && statusLine(note.title)) ?? workLogSummary(rows, running);
}

/**
 * What a running stretch is doing now, for the typing bubble: the latest thing Quiet wrote beside
 * its calls, else its latest step, else nothing yet.
 */
export function workLogStatus(rows: WorkLogRow[]) {
  const note = rows.findLast((row) => row.kind === "note");
  return (
    (note && statusLine(note.title)) ??
    rows.findLast((row) => row.kind !== "owner" && row.kind !== "note")?.title
  );
}

/** Narration as a status: its first sentence or line, without the trailing "…" or ":". */
function statusLine(text: string) {
  const first = text
    .replace(/\*\*|__|`/g, "")
    .split(/\n|(?<=[.!?])\s/)[0]!
    .trim()
    .replace(/(?:\.{1,3}|…|:)$/u, "")
    .trim();
  return first ? clip(first, 120) : undefined;
}

/** An intent as a title: one line, without a closing full stop. */
function taskLine(text: string | undefined) {
  const line = text?.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  return line ? clip(line, 120) : undefined;
}

/**
 * Whether any step in the stretch did not go through and was left that way, such as a call the
 * owner's policy blocked, even when Quiet carried on and the stretch ended on a step that worked.
 * A step Quiet got through by trying the same tool again does not count.
 */
export function workLogFailed(rows: WorkLogRow[]) {
  return workLogFailures(rows) > 0;
}

/** How many of Quiet's own steps the stretch took: what it did, read, or tried. */
export function workLogStepCount(rows: WorkLogRow[]) {
  return rows.filter((row) => STEP_KINDS.has(row.kind)).length;
}

/** How many steps in the stretch did not go through. */
export function workLogFailures(rows: WorkLogRow[]) {
  return rows.filter((row) => row.kind === "failed" && !row.recovered).length;
}

/** The last thing Quiet itself did, leaving out the owner's and helpers' news. */
function lastOwnStep(rows: WorkLogRow[]) {
  return rows.findLast((row) => STEP_KINDS.has(row.kind));
}

/** How many helpers the stretch handed work to at its end, one after another. */
function trailingHandoffs(rows: WorkLogRow[]) {
  const actions = rows.filter((row) => row.kind === "action");
  let count = 0;
  for (let index = actions.length - 1; index >= 0; index--) {
    if (actions[index]!.title !== HANDOFF_TITLE) break;
    count++;
  }
  return count;
}

/** A chat divider for an event that woke Quiet up, or undefined for any other entry. */
/**
 * The one line a turn gets when a helper's report started it and it ended without a word to the
 * owner, such as "Quiet answered Your calendar"; undefined when a report did not start it.
 */
export function helperTurnMarker(start: QuietTranscriptEntry, rows: WorkLogRow[]) {
  const report = parseHelperReport(start);
  if (!report) return undefined;
  const about = rows.filter((row) => row.thread === report.thread && row.kind === "action");
  if (about.some((row) => row.title === "Stopped a helper")) return `Quiet stopped ${report.title}`;
  if (about.some((row) => row.title === "Messaged a helper"))
    return `Quiet answered ${report.title}`;
  return `Quiet read ${report.title}'s report`;
}

export function workLogWakeLabel(entry: QuietTranscriptEntry) {
  if (isBrowserResume(entry)) return "You handed back the tab";
  const report = parseHelperReport(entry);
  return report ? helperReportTitle(report) : undefined;
}

/** The helper thread whose report woke Quiet, or undefined when the entry is not a report. */
export function workLogWakeThread(entry: QuietTranscriptEntry) {
  return parseHelperReport(entry)?.thread;
}

/**
 * Notices that belong to the work rather than the chat: Quiet's own messages to itself, helper
 * reports, and the owner taking or Quiet taking back a browser tab.
 */
export function isWorkLogEvent(entry: QuietTranscriptEntry) {
  const presentation = entry.userPresentation;
  if (presentation?.kind === "process") return entry.message.authorship?.actor !== "human";
  if (parseHelperReport(entry)) return true;
  if (entry.message.role !== "system") return false;
  const text = messageText(entry.message);
  return RECLAIM.test(text) || TAKEOVER.test(text);
}

/** An owner message sent while Quiet was still working. */
export function isOwnerSteer(entry: QuietTranscriptEntry) {
  return entry.message.role === "user" && entry.message.steering === true;
}

function entryRows(
  entry: QuietTranscriptEntry,
  scope: WorkPartScope,
  key: string,
  context: Context,
  position: number,
): WorkLogRow[] {
  const { message } = entry;
  const at = entryTimestamp(entry);
  if (isOwnerSteer(entry)) {
    return [
      row(key, "owner", "You replied", {
        detail: quoteFirstLine(messageText(message)),
        at,
      }),
    ];
  }
  if (isBrowserResume(entry)) {
    context.lookAfterHandBack = true;
    const tab = RESUME_TAB.exec(messageText(message))?.groups?.tab;
    return [
      row(key, "owner", "You handed back the tab", {
        detail: tab ? pageLine(nextPage(context, position, tab)) : undefined,
        at,
      }),
    ];
  }
  const report = parseHelperReport(entry);
  if (report) {
    const disclosures: WorkLogDisclosure[] = report.body
      ? [{ label: "Report", sections: [{ text: report.body }] }]
      : [];
    return [
      row(key, "helper", helperReportTitle(report), {
        detail: [report.reason, report.tabLine].filter(Boolean).join(" · ") || undefined,
        thread: report.thread,
        disclosures,
      }),
    ];
  }
  if (entry.userPresentation?.kind === "process") {
    const { headline, detail } = entry.userPresentation;
    return [
      row(key, "helper", headline, {
        disclosures: detail ? [{ label: "Details", sections: [{ text: detail }] }] : [],
      }),
    ];
  }
  if (message.role === "system") {
    const decidedByOwner = !message.authorship || message.authorship.actor === "human";
    return systemRows(messageText(message), key, at, context, decidedByOwner);
  }
  const note = scope === "all" && message.role === "assistant" ? noteRow(entry, key) : undefined;
  const tools = entry.tools.flatMap((block, blockIndex) =>
    blockToolCalls(block).flatMap((call, callIndex) => {
      const rowKey = `${key}:${call.id ?? `${blockIndex}:${callIndex}`}`;
      const file =
        block.kind === "file_edit" && !toolLabel(call)
          ? block.display?.path.split("/").at(-1)
          : undefined;
      if (!file) return toolRows(call, rowKey, context);
      return toolRows(call, rowKey, context).map((logged) =>
        logged.kind === "failed" || logged.running
          ? logged
          : { ...logged, title: `Edited ${file}` },
      );
    }),
  );
  return note ? [note, ...tools] : tools;
}

/** What Quiet wrote beside its tool calls, as a row in its own words. */
function noteRow(entry: QuietTranscriptEntry, key: string): WorkLogRow | undefined {
  const text = messageText(entry.message).trim();
  if (!text) return undefined;
  const line = text.replace(/\s+/g, " ");
  const clipped = clip(line, NOTE_LIMIT);
  return row(`${key}:note`, "note", clipped, {
    disclosures: clipped === line ? [] : [{ label: "Details", sections: [{ text }] }],
  });
}

function systemRows(
  text: string,
  key: string,
  at: number | undefined,
  context: Context,
  decidedByOwner: boolean,
): WorkLogRow[] {
  const reclaim = RECLAIM.exec(text)?.groups;
  // Written after Quiet's own reclaim call, which already has its row in this stretch.
  if (reclaim && context.reclaimed) return [];
  if (reclaim) return [row(key, "action", "Took back the tab", { detail: reclaim.title })];
  const takeover = TAKEOVER.exec(text)?.groups;
  if (takeover) return [row(key, "owner", "You took over the tab", { detail: takeover.title, at })];
  const approval = APPROVAL_LINE.exec(text)?.groups;
  if (!approval) return [];
  const subject = approvalSubject(approval.title!);
  // The owner's policy and its reviewer decide most steps without asking; only the owner's own
  // decisions read as theirs. An automatic approval adds nothing to the step it let through.
  if (approval.label === "Approved")
    return decidedByOwner ? [row(key, "owner", `You allowed ${subject}`, { at })] : [];
  if (approval.label === "Denied")
    return [
      decidedByOwner
        ? row(key, "owner", `You declined ${subject}`, { at })
        : row(key, "helper", `Your policy declined ${subject}`),
    ];
  if (approval.label === "Expired")
    return [row(key, "failed", `Your approval for ${subject} expired`)];
  return [];
}

function toolRows(call: NormalizedToolCall, key: string, context: Context): WorkLogRow[] {
  const rows = describedToolRows(call, key, context);
  const [first] = rows;
  if (first) {
    const fresh = freshBrowserFiles(call, context);
    if (Object.keys(fresh).length) rows[0] = { ...first, ...fresh };
  }
  for (const logged of rows) context.tools.set(logged, call.name);
  return rows;
}

/** The screenshot and evidence a call's result brings that this stretch has not shown yet. */
function freshBrowserFiles(
  call: NormalizedToolCall,
  context: Context,
): Pick<WorkLogRow, "screenshot" | "recording" | "networkLog"> {
  const fresh: Pick<WorkLogRow, "screenshot" | "recording" | "networkLog"> = {};
  const { recording, networkLog } = browserEvidenceOf(call);
  const screenshot = browserMilestoneOf(call);
  if (screenshot && !context.shown.has(screenshot.artifactId)) {
    context.shown.add(screenshot.artifactId);
    fresh.screenshot = screenshot;
  }
  if (recording && !context.shown.has(recording.artifactId)) {
    context.shown.add(recording.artifactId);
    fresh.recording = recording;
  }
  if (networkLog && !context.shown.has(networkLog.artifactId)) {
    context.shown.add(networkLog.artifactId);
    fresh.networkLog = networkLog;
  }
  return fresh;
}

/**
 * A call that has no result and whose turn is over was cut short, such as by the owner steering
 * mid-step. Nothing went wrong with it, so it reads as interrupted rather than failed.
 */
function wasInterrupted(call: NormalizedToolCall) {
  return call.failed && !call.preview?.trim();
}

function describedToolRows(call: NormalizedToolCall, key: string, context: Context): WorkLogRow[] {
  if (SILENT_TOOLS.has(call.name)) return [];
  if (toolRenderKind(call) === "silent" || isChatCall(call)) return [];
  if (call.name === "policy_denied") {
    const blocked = row(
      key,
      "failed",
      `Your policy blocked ${approvalSubject(toolArgs(call).title ?? "")}`,
    );
    context.blocked.push(blocked);
    return [blocked];
  }
  const running = !call.completed && !call.failed;
  const details = toolResult(call, browserDetailsSchema);
  const disclosures = [callDisclosure(call)];
  if (call.name === "browser_observe") return observeRows(call, key, details, context, disclosures);
  const described = describe(call, details, context);
  const interrupted = wasInterrupted(call) && !isFailedStatus(details);
  const failed = (call.failed && !interrupted) || isFailedStatus(details);
  let title: string;
  if (running) title = described.running;
  else if (interrupted) title = `Interrupted: ${described.running}`;
  else if (failed) title = described.failed ?? `Couldn't ${described.attempt}`;
  else title = described.done;
  let state: "done" | "running" | "failed" = failed ? "failed" : "done";
  if (running) state = "running";
  const factualKind = toolLabel(call)
    ? effectKind(toolEffect(call.name, call.args ?? {}), state)
    : undefined;
  const extra = described.brief
    ? [{ label: "Brief" as const, sections: [{ text: described.brief }] }]
    : [];
  let kind: WorkLogRow["kind"] = failed ? "failed" : described.kind;
  if (interrupted) kind = "look";
  let detail = described.detail;
  if (failed)
    detail = takeOverBlock(context)
      ? BLOCKED_DETAIL
      : (failureMessage(details) ?? described.detail);
  const logged: WorkLogRow = {
    key,
    kind,
    running,
    title,
    detail,
    meta: failed ? undefined : described.meta,
    helpers: described.helpers,
    thread: described.thread,
    disclosures: [...extra, ...disclosures],
  };
  if (factualKind) logged.factualKind = factualKind;
  const intent = taskLine(toolArgs(call).intent);
  if (intent) logged.intent = intent;
  return [logged];
}

/** How the page differs from the last time someone looked at it, when that is worth saying. */
function pageChangeNote(look: { unchanged: boolean; afterHandBack: boolean; firstView: boolean }) {
  if (look.afterHandBack)
    return look.unchanged ? "unchanged since you had it" : "changed while you had it";
  if (look.unchanged || look.firstView) return undefined;
  return "changed since last look";
}

/** Each effect class in the owner's words: how it reads done, while running, and after "Tried to". */
const EFFECT_KINDS = {
  "local-read": { done: "Only read", running: "Reading", attempt: "read" },
  "local-write": { done: "Changed a file", running: "Changing a file", attempt: "change a file" },
  "memory-write": { done: "Changed memory", running: "Changing memory", attempt: "change memory" },
  execute: { done: "Ran a command", running: "Running a command", attempt: "run a command" },
  communicate: { done: "Sent a message", running: "Sending a message", attempt: "send a message" },
  "mutate-remote": {
    done: "Changed something online",
    running: "Changing something online",
    attempt: "change something online",
  },
  fetch: {
    done: "Read from the web",
    running: "Reading from the web",
    attempt: "read from the web",
  },
  "control-release": {
    done: "Handed you control",
    running: "Handing you control",
    attempt: "hand you control",
  },
  unknown: { done: "Used a tool", running: "Using a tool", attempt: "use a tool" },
} satisfies Record<QuietToolEffect, { done: string; running: string; attempt: string }>;

function effectKind(effect: QuietToolEffect, state: "done" | "running" | "failed") {
  const kind = EFFECT_KINDS[effect];
  return state === "failed" ? `Tried to ${kind.attempt}` : kind[state];
}

/** A failed call right after a policy block is the call it stopped; one row tells both. */
function takeOverBlock(context: Context) {
  const blocked = context.blocked.shift();
  if (blocked) context.dropped.add(blocked);
  return Boolean(blocked);
}

function observeRows(
  call: NormalizedToolCall,
  key: string,
  details: BrowserDetails | undefined,
  context: Context,
  disclosures: WorkLogDisclosure[],
): WorkLogRow[] {
  const running = !call.completed && !call.failed;
  if (running) return [{ key, kind: "look", running, title: "Looking at the page", disclosures }];
  const observation = details?.observation;
  const page = observation?.title?.trim() || host(observation?.url) || "the page";
  if (wasInterrupted(call) && !isFailedStatus(details)) {
    return [{ key, kind: "look", running, title: "Interrupted: Looking at the page", disclosures }];
  }
  if (call.failed || isFailedStatus(details)) {
    return [
      {
        key,
        kind: "failed",
        running,
        title: `Couldn't look at ${page}`,
        detail: failureMessage(details),
        disclosures,
      },
    ];
  }
  const args = toolArgs(call);
  const search = args.search?.trim() ?? "";
  const screenshot = args.screenshot === true;
  const pageKey = observation?.url ?? page;
  const firstView = !context.seenPages.has(pageKey);
  context.seenPages.add(pageKey);
  const afterHandBack = context.lookAfterHandBack;
  context.lookAfterHandBack = false;
  const changes = observation?.changes;
  const unchanged =
    Boolean(observation?.textUnchangedFrom) && !changes?.added?.length && !changes?.removed?.length;
  if (unchanged && !search && !screenshot && !firstView && !afterHandBack) return [];
  let title = `Looked at ${page}`;
  if (search) title = `Searched the page for "${search}"`;
  else if (screenshot) title = `Took a screenshot of ${page}`;
  const change = pageChangeNote({ unchanged, afterHandBack, firstView });
  return [
    {
      key,
      kind: "look",
      running,
      title,
      detail: [host(observation?.url), change].filter(Boolean).join(" · ") || undefined,
      disclosures,
    },
  ];
}

type Described = {
  kind: "action" | "look";
  done: string;
  running: string;
  /** Follows "Couldn't". */
  attempt: string;
  /** The whole title for a failure, when the tool already words its own. */
  failed?: string;
  detail?: string;
  meta?: string;
  brief?: string;
  helpers?: WorkLogHelper[];
  thread?: string;
};

/** How a step reads: the agent's label when it gave one the tool's own title does not beat. */
function describe(
  call: NormalizedToolCall,
  details: BrowserDetails | undefined,
  context: Context,
): Described {
  const described = describeTemplate(call, details, context);
  const label = toolLabel(call);
  if (!label) return described;
  return {
    ...described,
    done: label,
    running: label,
    attempt: label,
    failed: `Couldn't finish: ${label}`,
  };
}

function describeTemplate(
  call: NormalizedToolCall,
  details: BrowserDetails | undefined,
  context: Context,
): Described {
  const args = toolArgs(call);
  const page = pageOf(details);
  if (call.name === "browser_run") return describeScript(args.code ?? "", page);
  if (call.name === "browser_manage") return describeManage(args, details, page, context);
  if (call.name.startsWith("page_")) return describePageTool(call, details);
  if (call.name === "thread_report") {
    const status = helperStatus(args.status ?? "done", undefined);
    return {
      kind: "action",
      done: status === "done" ? "Reported back" : `Reported back: ${HELPER_STATUS_LABELS[status]}`,
      running: "Reporting back",
      attempt: "report back",
      detail: args.answer ? helperResultLine(args.answer) : undefined,
    };
  }
  if (call.name === "thread_start") {
    const title = args.title?.trim() || "a task";
    const thread = toolResult(call, threadStartResultSchema)?.thread;
    if (thread) context.helperTitles.set(thread, title);
    return {
      kind: "action",
      done: HANDOFF_TITLE,
      running: "Handing off to a helper",
      attempt: "hand off to a helper",
      detail: title,
      meta: context.policyAllowed.has(title) ? "Allowed by your policy" : undefined,
      brief: args.task?.trim() || undefined,
      thread,
    };
  }
  if (call.name === "thread_wait") return describeWait(call, context);
  if (call.name === "thread_message" || call.name === "thread_stop") {
    const title = args.thread ? context.helperTitles.get(args.thread) : undefined;
    return call.name === "thread_message"
      ? {
          kind: "action",
          done: "Messaged a helper",
          running: "Messaging a helper",
          attempt: "message a helper",
          detail: title,
          thread: args.thread,
        }
      : {
          kind: "action",
          done: "Stopped a helper",
          running: "Stopping a helper",
          attempt: "stop a helper",
          detail: title,
          thread: args.thread,
        };
  }
  if (call.name === "skill_view") {
    const name = quotedName(args.name);
    return {
      kind: "look",
      done: name ? `Read the ${name} skill` : "Read a skill",
      running: "Reading a skill",
      attempt: "read the skill",
    };
  }
  if (call.name === "skill_manage") {
    const first = args.operations?.[0] ?? { action: args.action, name: args.name };
    const name = quotedName(first.name);
    const skill = name ? `the ${name} skill` : "a skill";
    if (first.action === "create")
      return {
        kind: "action",
        done: name ? `Saved a new skill, ${name}` : "Saved a new skill",
        running: "Saving a skill",
        attempt: "save the skill",
      };
    if (first.action === "delete")
      return {
        kind: "action",
        done: `Deleted ${skill}`,
        running: "Deleting a skill",
        attempt: `delete ${skill}`,
      };
    return {
      kind: "action",
      done: `Updated ${skill}`,
      running: "Updating a skill",
      attempt: `update ${skill}`,
    };
  }
  if (call.name === "threads_list") {
    return {
      kind: "look",
      done: "Checked on helpers",
      running: "Checking on helpers",
      attempt: "check on helpers",
    };
  }
  const title = toolDisplayTitle(call);
  return {
    kind: isLookTool(call.name) ? "look" : "action",
    done: title,
    running: title,
    attempt: lowerFirst(title),
    failed: title,
  };
}

function describeManage(
  args: ToolArgs,
  details: BrowserDetails | undefined,
  page: Page,
  context: Context,
): Described {
  const target = host(args.url) ?? page.host;
  if (args.operation === "reclaim") context.reclaimed = true;
  const where = target ?? "a page";
  switch (args.operation) {
    case "open":
      return {
        kind: "action",
        done: `Opened ${where}`,
        running: `Opening ${where}`,
        attempt: `open ${where}`,
        detail: page.title,
      };
    case "tabs":
      return {
        kind: "look",
        done: "Checked the open tabs",
        running: "Checking the open tabs",
        attempt: "check the open tabs",
      };
    case "accounts":
      return {
        kind: "look",
        done: "Checked saved accounts",
        running: "Checking saved accounts",
        attempt: "check saved accounts",
        detail: target,
      };
    case "authenticate":
      return {
        kind: "action",
        done: target ? `Signed in to ${target}` : "Signed in",
        running: "Signing in",
        attempt: "sign in",
        detail: details?.signedInAs,
      };
    case "handoff":
      return {
        kind: "action",
        done: "Asked you to take over the tab",
        running: "Asking you to take over the tab",
        attempt: "hand you the tab",
        detail: args.reason ?? details?.handoff?.reason,
      };
    case "reclaim":
      return {
        kind: "action",
        done: "Took back the tab",
        running: "Taking back the tab",
        attempt: "take back the tab",
        detail: page.title,
      };
    case "release":
      return {
        kind: "action",
        done: "Let go of the tab",
        running: "Letting go of the tab",
        attempt: "let go of the tab",
        detail: page.title,
      };
    case "procedure":
      return {
        kind: "action",
        done: "Ran a saved procedure",
        running: "Running a saved procedure",
        attempt: "run a saved procedure",
        detail: page.title,
      };
    default:
      return {
        kind: "action",
        done: "Worked with the browser",
        running: "Working with the browser",
        attempt: "work with the browser",
      };
  }
}

type StepKind = "action" | "look";

/** A helper's own browser steps. They act on element refs, so the site is all there is to name. */
function describePageTool(
  call: NormalizedToolCall,
  details: BrowserDetails | undefined,
): Described {
  const args = toolArgs(call);
  const site = host(details?.url);
  const step = (
    done: string,
    running: string,
    attempt: string,
    kind: StepKind = "action",
  ): Described => ({ kind, done, running, attempt, detail: site });
  const quoted = quotedName;
  switch (call.name) {
    case "page_navigate": {
      const where = host(args.url) ?? "a page";
      return { ...step(`Opened ${where}`, `Opening ${where}`, `open ${where}`), detail: undefined };
    }
    case "page_back":
      return step("Went back", "Going back", "go back");
    case "page_click":
      return step("Clicked on the page", "Clicking", "click");
    case "page_type": {
      const text = quoted(args.text);
      return step(text ? `Typed ${text}` : "Typed into a field", "Typing", "type");
    }
    case "page_select": {
      const value = quoted(args.values?.[0]);
      return step(value ? `Picked ${value}` : "Picked an option", "Picking", "pick an option");
    }
    case "page_check":
      return args.checked === false
        ? step("Unticked a box", "Unticking a box", "untick a box")
        : step("Ticked a box", "Ticking a box", "tick a box");
    case "page_press":
      return step(`Pressed ${args.key ?? "a key"}`, "Pressing a key", "press a key");
    case "page_scroll": {
      const direction = args.direction === "up" ? "up" : "down";
      return step(`Scrolled ${direction}`, `Scrolling ${direction}`, "scroll", "look");
    }
    case "page_wait":
      return step("Waited for the page", "Waiting for the page", "wait for the page", "look");
    case "page_find": {
      const text = quoted(args.text);
      const done = text ? `Searched the page for ${text}` : "Searched the page";
      return step(done, "Searching the page", "search the page", "look");
    }
    case "page_read":
      return step("Read the page", "Reading the page", "read the page", "look");
    case "page_batch": {
      const actions = args.actions ?? [];
      const phrase = pageBatchStepPhrase(actions[0]);
      const more = actions.length - 1;
      const done = more > 0 ? `${phrase} and ${more} more step${more === 1 ? "" : "s"}` : phrase;
      return step(done, "Working on the page", "work on the page");
    }
    default:
      return step("Worked on the page", "Working on the page", "work on the page");
  }
}

/** How the first step of a page batch reads. */
function pageBatchStepPhrase(first: NonNullable<ToolArgs["actions"]>[number] | undefined) {
  switch (first?.type) {
    case "type": {
      const text = quotedName(first.text);
      return text ? `Typed ${text}` : "Typed into a field";
    }
    case "press":
      return `Pressed ${first.key ?? "a key"}`;
    case "select":
      return "Picked an option";
    case "check":
      return "Ticked a box";
    default:
      return "Clicked on the page";
  }
}

/** A step a page script took: its past-tense verb, the verb's base form, and what it acted on. */
type ScriptStep = { verb: string; base?: string; object?: string; reads?: boolean };

const SCRIPT_PATTERNS: [RegExp, (match: RegExpMatchArray) => ScriptStep][] = [
  [
    /\bpage\.goto\(\s*[`'"]([^`'"]+)[`'"]/g,
    (m) => ({ verb: "Opened", base: "open", object: host(m[1]) ?? m[1] }),
  ],
  [/\.goBack\(/g, () => ({ verb: "Went back", base: "go back" })],
  [/\.goForward\(/g, () => ({ verb: "Went forward", base: "go forward" })],
  [/\.reload\(/g, () => ({ verb: "Reloaded the page", base: "reload the page" })],
  [
    /getBy(Role|Text|Label|Placeholder|Title)\(([^)]*)\)(?:\.(?:first|last|nth)\([^)]*\))*\.(click|dblclick|check|uncheck|fill|selectOption|hover)\(\s*(?:[`'"]([^`'"]*)[`'"])?/g,
    ([, method, args, action, value]) => {
      const name = elementName(method!, args!);
      if (action === "fill")
        return { verb: "Filled", base: "fill", object: name ? `"${name}"` : "a field" };
      if (action === "selectOption") {
        const picked = value || name;
        return { verb: "Picked", base: "pick", object: picked ? `"${picked}"` : "an option" };
      }
      if (action === "hover")
        return { verb: "Pointed at", base: "point at", object: name ? `"${name}"` : "an element" };
      if (action === "check" || action === "uncheck")
        return {
          verb: action === "check" ? "Ticked" : "Unticked",
          base: action === "check" ? "tick" : "untick",
          object: name ? `"${name}"` : "a box",
        };
      if (name) return { verb: "Clicked", base: "click", object: `"${name}"` };
      const role = method === "Role" ? /^\s*[`'"]([a-z]+)[`'"]/.exec(args!)?.[1] : undefined;
      return { verb: "Clicked", base: "click", object: role ? `a ${role}` : "an element" };
    },
  ],
  [/\.(?:click|dblclick)\(/g, () => ({ verb: "Clicked", base: "click", object: "an element" })],
  [
    /keyboard\.press\(\s*[`'"]([^`'"]+)[`'"]/g,
    (m) => ({ verb: "Pressed", base: "press", object: m[1] }),
  ],
  [/\.press\(\s*[`'"]([^`'"]+)[`'"]/g, (m) => ({ verb: "Pressed", base: "press", object: m[1] })],
  [
    /mouse\.wheel\(|scrollIntoView|scrollBy\(|scrollTo\(/g,
    () => ({ verb: "Scrolled the page", base: "scroll the page" }),
  ],
  [
    /\.(?:textContent|innerText|allTextContents|allInnerTexts|getAttribute|inputValue|count|isVisible)\(|\.evaluate\(/g,
    () => ({ verb: "Read", reads: true }),
  ],
  [
    /waitForTimeout\(|waitForLoadState\(|waitForSelector\(|waitForURL\(/g,
    () => ({ verb: "Waited", reads: true }),
  ],
];

/** Names a page script by the first thing it does, since scripts carry no description. */
function describeScript(code: string, page: Page): Described {
  const found: { at: number; step: ScriptStep }[] = [];
  const claimed = new Set<number>();
  for (const [pattern, toStep] of SCRIPT_PATTERNS) {
    for (const match of code.matchAll(pattern)) {
      const at = match.index ?? 0;
      const end = at + match[0].length - 1;
      if (claimed.has(end)) continue;
      claimed.add(end);
      found.push({ at, step: toStep(match) });
    }
  }
  found.sort((a, b) => a.at - b.at);
  const actions = found.filter(({ step }) => !step.reads).map(({ step }) => step);
  const where = page.title ?? page.host ?? "the page";
  const detail = [page.title, page.host].filter(Boolean).join(" · ") || undefined;
  if (!actions.length) {
    const read = found.some(({ step }) => step.verb === "Read");
    if (read)
      return {
        kind: "look",
        done: `Read ${where}`,
        running: `Reading ${where}`,
        attempt: `read ${where}`,
        detail: page.host,
      };
    if (found.length)
      return {
        kind: "look",
        done: `Waited for ${where} to load`,
        running: `Waiting for ${where} to load`,
        attempt: `wait for ${where}`,
        detail: page.host,
      };
    return {
      kind: "action",
      done: `Worked on ${where}`,
      running: `Working on ${where}`,
      attempt: `work on ${where}`,
      detail: page.host,
    };
  }
  const first = actions[0]!;
  const phrase = [first.verb, first.object].filter(Boolean).join(" ");
  const more = actions.length - 1;
  const done = more ? `${phrase} and ${more} more step${more === 1 ? "" : "s"}` : phrase;
  return {
    kind: "action",
    done,
    running: `Working on ${where}`,
    attempt: [first.base ?? lowerFirst(first.verb), first.object].filter(Boolean).join(" "),
    detail,
  };
}

function describeWait(call: NormalizedToolCall, context: Context): Described {
  const args = toolArgs(call);
  const threads = args.threads ?? [];
  const result = toolResult(call, threadWaitResultSchema);
  const helpers: WorkLogHelper[] = [];
  for (const summary of result?.reported ?? []) {
    const thread = summary.thread ?? "";
    const title = summary.title ?? context.helperTitles.get(thread) ?? "Helper";
    if (thread) context.helperTitles.set(thread, title);
    const status = helperStatus(summary.report?.status, summary.report?.answer);
    helpers.push({
      thread,
      title,
      status,
      statusLabel: HELPER_STATUS_LABELS[status],
      result: summary.report?.answer ? helperResultLine(summary.report.answer) : undefined,
    });
  }
  for (const thread of result?.running ?? []) {
    helpers.push({
      thread,
      title: context.helperTitles.get(thread) ?? "Helper",
      status: "running",
      statusLabel: HELPER_STATUS_LABELS.running,
    });
  }
  const count = threads.length || helpers.length;
  const waiting = count === 1 ? "a thread" : `${count} threads`;
  const timedOut = (result?.running?.length ?? 0) > 0;
  const seconds = args.timeoutSeconds ?? 120;
  let done = helpers.length === 1 ? "A thread reported back" : "Threads reported back";
  if (timedOut) done = `Stopped waiting after ${waitLength(seconds)}`;
  return {
    kind: "action",
    done,
    running: `Waiting for ${waiting}`,
    attempt: `hear back from ${waiting}`,
    helpers: helpers.length ? helpers : undefined,
  };
}

const HELPER_STATUS_LABELS = {
  blocked: "Blocked",
  done: "Done",
  needs_decision: "Needs a decision",
  needs_owner: "Needs you",
  running: "Still running",
  stopped: "Stopped",
} satisfies Record<WorkLogHelperStatus, string>;

type HelperReport = {
  thread: string;
  title: string;
  status: WorkLogHelperStatus;
  reason?: string;
  tabLine?: string;
  body?: string;
};

function parseHelperReport(entry: QuietTranscriptEntry): HelperReport | undefined {
  if (entry.message.role !== "user" || entry.message.authorship?.actor !== "agent") return;
  const text = messageText(entry.message);
  const header = REPORT_HEADER.exec(text);
  if (!header?.groups) return;
  const lines = text.slice(header[0].length).split("\n");
  const kept = lines.filter(
    (line) =>
      !line.startsWith("It left off in tab ") &&
      !line.startsWith("It holds tab ") &&
      !line.startsWith("It is waiting for your reply"),
  );
  const body = kept.join("\n").trim();
  const status = helperStatus(header.groups.status, body);
  const left = lines.some((line) => line.startsWith("It left off in tab "));
  const holds = lines.some((line) => line.startsWith("It holds tab "));
  return {
    thread: header.groups.thread!,
    title: header.groups.title || "A helper",
    status,
    reason: body ? helperResultLine(body) : undefined,
    tabLine: helperTabLine(left, holds),
    body: body || undefined,
  };
}

function helperTabLine(left: boolean, holds: boolean) {
  if (left) return "its tab is back with Quiet";
  if (holds) return "it still holds its tab";
  return undefined;
}

function helperReportTitle(report: HelperReport) {
  switch (report.status) {
    case "done":
      return `${report.title} finished`;
    case "blocked":
      return `${report.title} is blocked`;
    case "needs_decision":
      return `${report.title} needs a decision`;
    case "needs_owner":
      return `${report.title} needs you`;
    case "stopped":
      return `${report.title} stopped`;
    case "running":
      return `${report.title} is still running`;
  }
}

/** A helper that failed part way reports "blocked" with a failure line; the owner reads "stopped". */
function helperStatus(status: string | undefined, answer: string | undefined): WorkLogHelperStatus {
  if (answer && /^The helper (?:failed|stopped|was stopped)/.test(answer.trim())) return "stopped";
  if (status === "done" || status === "blocked" || status === "needs_decision") return status;
  if (status === "needs_owner") return status;
  return "blocked";
}

/**
 * The first line of a helper's answer, in the owner's words, without a shouted heading. A list
 * clips it to one glance; a place that has room for the whole line passes a longer limit.
 */
export function helperResultLine(answer: string, limit = 140) {
  const first = answer
    .trim()
    .split("\n")[0]!
    .trim()
    .replace(/^[#*\s]+|\*+$/g, "")
    .replace(/^[A-Z][A-Z ]{2,}\s*[—:–-]\s*/, "");
  if (/^The helper failed: The operation was aborted\.?$/.test(first))
    return "Cancelled partway through";
  const failure = /^The helper failed: (.+)$/.exec(first)?.[1];
  return clip(failure ?? first, limit);
}

function isBrowserResume(entry: QuietTranscriptEntry) {
  const authorship = entry.message.authorship;
  return (
    entry.userPresentation?.kind === "process" &&
    authorship?.actor === "quiet" &&
    (authorship.trigger_id?.startsWith("browser-resume:") ||
      authorship.trigger_label === "Browser control returned")
  );
}

/** The page a tab showed the next time Quiet looked at it or acted on it in this stretch. */
function nextPage(context: Context, position: number, tab: string) {
  for (const { index, scope } of context.parts.slice(position + 1)) {
    if (scope === "reasoning") continue;
    for (const call of entryCalls(context.entries[index]!)) {
      if (!call.name.startsWith("browser_")) continue;
      const details = toolResult(call, browserDetailsSchema);
      if (details?.tab !== tab && toolArgs(call).tab !== tab) continue;
      const page = pageOf(details);
      if (page.title || page.host) return page;
    }
  }
  return {};
}

/** The page a browser step ended on: its title and site. */
type Page = { title?: string; host?: string };

function pageOf(details: BrowserDetails | undefined): Page {
  const observation = details?.observation;
  const tab =
    details?.tabs?.find((candidate) => candidate.id === details.tab) ??
    details?.tabs?.find((candidate) => candidate.active);
  const url = observation?.url ?? tab?.url;
  return {
    title: observation?.title?.trim() || tab?.title?.trim() || undefined,
    host: host(url),
  };
}

function pageLine(page: Page) {
  return [page.title, page.host].filter(Boolean).join(" · ") || undefined;
}

function entryCalls(entry: QuietTranscriptEntry) {
  return entry.tools.flatMap(blockToolCalls);
}

function blockToolCalls(block: QuietToolBlock) {
  return block.kind === "activity" ? block.views.map((view) => view.call) : [block.call];
}

function isChatCall(call: NormalizedToolCall) {
  const kind = toolRenderKind(call);
  return kind === "ask" || kind === "image";
}

const LOOK_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_extract",
  "recall_open",
  "recall",
]);

function isLookTool(name: string) {
  return LOOK_TOOLS.has(name) || /^(?:read|search|list|get|find)_/.test(name);
}

function isFailedStatus(details: BrowserDetails | undefined) {
  return details?.status === "failed" || details?.status === "uncertain" || details?.ok === false;
}

/** Sentences written for the model: tool names, code, locators. */
const TECHNICAL =
  /\b[a-z]+_[a-z_]+\b|[(){}[\]<>=`]|\blocator\b|\bawait\b|\bstack\b|\bref\b|\bms\b|invalid input|\bexpected\b.*\breceived\b/i;
/** A camelCase identifier such as `waitForTimeout`; case matters, so it stands apart. */
const IDENTIFIER = /\b[a-z]+[A-Z][a-zA-Z]*\b/;

/** Why a step failed, in the owner's words: no tab or thread ids, no sentences naming tools. */
function failureMessage(details: BrowserDetails | undefined) {
  const raw = details?.code?.error ?? details?.message;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const text =
    trimmed.startsWith("{") || trimmed.startsWith("[") ? (thrownMessage(trimmed) ?? "") : trimmed;
  const cleaned = text
    .split("\n")[0]!
    .replace(/\btab [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "the tab")
    .replace(/\s*\(?helper:[0-9a-f]+\)?/gi, "")
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !TECHNICAL.test(sentence) && !IDENTIFIER.test(sentence))
    .join(" ")
    .trim();
  return cleaned ? clip(cleaned, 160) : undefined;
}

function callDisclosure(call: NormalizedToolCall): WorkLogDisclosure {
  const sections: WorkLogDisclosure["sections"] = [];
  const code = toolArgs(call).code;
  const rest = Object.fromEntries(
    Object.entries(call.args ?? {}).filter(([name]) => name !== "code"),
  );
  if (Object.keys(rest).length)
    sections.push({
      title: "Arguments",
      text: bounded(JSON.stringify(rest, null, 2)),
      monospaced: true,
    });
  if (code) sections.push({ title: "Code", text: bounded(code), monospaced: true });
  const body: JsonValue | undefined = toolResultBody(call);
  const result = body === undefined ? call.preview : JSON.stringify(body, null, 2);
  if (result) sections.push({ title: "Result", text: bounded(result), monospaced: true });
  return { label: "Details", sections };
}

/** Reasoning joins the row's Details, ahead of the raw arguments and result. */
function addReasoning(target: WorkLogRow, reasoning: string[]) {
  const text = reasoning.join("\n\n");
  const details = target.disclosures.find((disclosure) => disclosure.label === "Details");
  const existing = details?.sections[0]?.title === "Reasoning" ? details.sections[0] : undefined;
  if (existing) existing.text = `${existing.text}\n\n${text}`;
  else if (details) details.sections.unshift({ title: "Reasoning", text });
  else target.disclosures.push({ label: "Details", sections: [{ title: "Reasoning", text }] });
}

/** Plain names for what an approval was about, keyed by the tool it guarded. */
const APPROVAL_SUBJECTS = new Map([
  ["browser_run", "a step in the browser"],
  ["browser_open", "opening a page"],
  ["browser_handoff", "handing you the tab"],
  ["browser_reclaim", "taking back the tab"],
  ["browser_release", "letting go of the tab"],
  ["browser_authenticate", "signing in"],
  ["browser_accounts", "reading saved accounts"],
  ["browser_procedure", "running a saved procedure"],
  ["thread_start", "starting a helper"],
  ["email_send", "sending an email"],
  ["skill_manage", "changing a skill"],
]);

/**
 * What an approval was about, in words: "Allow helper: Kayak" names the helper, and "Allow
 * browser open (browser_open)" the action its tool takes.
 */
function approvalSubject(title: string) {
  const helper = /^Allow helper: (.+)$/.exec(title)?.[1];
  if (helper) return helper;
  const match = /^Allow (.+?)(?: \(([a-z0-9_]+)\))?$/.exec(title);
  const known = match?.[2] ? APPROVAL_SUBJECTS.get(match[2]) : undefined;
  return known ?? match?.[1]?.replace(/_/g, " ") ?? title;
}

function row(
  key: string,
  kind: WorkLogRowKind,
  title: string,
  extra: Partial<Omit<WorkLogRow, "key" | "kind" | "title">> = {},
): WorkLogRow {
  return { key, kind, running: false, title, disclosures: [], ...extra };
}

function host(url: string | undefined) {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, "") || undefined;
  } catch {
    return undefined;
  }
}

/** The accessible name a locator targets; a role on its own names no element. */
function elementName(method: string, args: string) {
  const named = /name:\s*[`'"]([^`'"]+)[`'"]/.exec(args)?.[1];
  if (named || method === "Role") return named;
  return /^\s*[`'"]([^`'"]+)[`'"]/.exec(args)?.[1];
}

function quotedName(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? `"${clip(trimmed, 40)}"` : undefined;
}

function quoteFirstLine(text: string) {
  const first = text.trim().split("\n")[0]?.trim();
  return first ? `"${clip(first, 80)}"` : undefined;
}

function waitLength(seconds: number) {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} min`;
}

function clip(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function bounded(text: string) {
  return text.length > DETAILS_LIMIT ? `${text.slice(0, DETAILS_LIMIT)}\n…` : text;
}

function lowerFirst(text: string) {
  return text ? text[0]!.toLowerCase() + text.slice(1) : text;
}

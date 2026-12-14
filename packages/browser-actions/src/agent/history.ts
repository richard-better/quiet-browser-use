/**
 * What a request carries of the agent's history. Every page tool result ends with the page's
 * snapshot; once a later result shows the page again, an earlier snapshot of more than
 * `KEPT_SNAPSHOT` characters is superseded, and superseded snapshots leave the request together,
 * each replaced by a line saying so and its list of changes shortened, once they pass
 * `STALE_SNAPSHOTS` characters. At most the newest `SCREENSHOTS_IN_CONTEXT` screenshots stay as
 * images.
 *
 * What is cut follows from the history alone, so the same history always gives the same request.
 * Cutting in batches is for the provider's prompt cache, which serves a request only the whole of
 * an earlier one: a request that changed any earlier message was read afresh after the cached
 * system prompt. Cutting each snapshot as soon as it was superseded (benchmark round 5, on the
 * belief that a cache serves any shared start) left 3,328 of 27,051 input tokens cached on Google
 * Flights (batch 2026-12-07T23-59-14.926Z), where an unchanged history had 27,520 of 34,294. A
 * stale page costs a twentieth of a fresh one in the cache, so keeping a few until a cut costs
 * less than reading the whole history afresh at every turn. Not many, though: a request's time
 * grows with all it carries, cached or not, from a median 1.8 s under 8,000 tokens to 3.0 s over
 * 30,000 (Google Flights, batches 2026-12-08).
 *
 * The budget is near its best. Replaying the Online-Mind2Web histories of 2026-12-09 and 2026-12-10
 * through this function, with the backend serving only a request that extends the whole previous
 * one (as its cached tokens show), 100,000 costs 9% less in history than 24,000 but nearly
 * doubles the median largest request (48,000 to 87,000 characters); 12,000 costs 17% more.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { EFFECT_LINES, SNAPSHOT_MARKER, SUPERSEDED } from "../page";

/** A superseded snapshot of at most this many characters stays: it costs little. */
export const KEPT_SNAPSHOT = 4_000;

/** Superseded snapshots stay until together they pass this many characters, then all go. */
export const STALE_SNAPSHOTS = 24_000;

/** How much of a superseded result's list of changes stays, as the record of what it did. */
export const KEPT_CHANGES = 1_000;

/** Keep the latest pair for comparison. Evict three at once to preserve the cached prefix. */
const SCREENSHOT_PAIR = 2;
const SCREENSHOT_BATCH = 3;
export const SCREENSHOTS_IN_CONTEXT = SCREENSHOT_PAIR + SCREENSHOT_BATCH - 1;

/** A text in the history: the message it is in, and its part (-1 for a plain string content). */
type Located = { message: number; part: number; text: string };

/** Every text in the history that carries a page snapshot or a page_find result, oldest first. */
function snapshotsIn(messages: readonly AgentMessage[]): Located[] {
  const found: Located[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user") {
      if (typeof message.content === "string") {
        if (message.content.includes(SNAPSHOT_MARKER))
          found.push({ message: index, part: -1, text: message.content });
        return;
      }
      message.content.forEach((part, at) => {
        if (part.type === "text" && part.text.includes(SNAPSHOT_MARKER))
          found.push({ message: index, part: at, text: part.text });
      });
      return;
    }
    if (message.role !== "toolResult") return;
    message.content.forEach((part, at) => {
      if (
        part.type === "text" &&
        (part.text.includes(SNAPSHOT_MARKER) ||
          message.toolName === "page_find" ||
          (message.toolName === "page_run" &&
            (message.details as { observation?: unknown } | undefined)?.observation === "find"))
      )
        found.push({ message: index, part: at, text: part.text });
    });
  });
  return found;
}

/** The text with its snapshot replaced by the superseded line and its changes shortened. */
function stub(text: string) {
  const at = text.lastIndexOf(SNAPSHOT_MARKER);
  return at < 0
    ? `[Older page_find result removed. Refs remain valid as evidenceRefs. Find the text again if needed.]`
    : `${shortenChanges(text.slice(0, at))}${SNAPSHOT_MARKER}${SUPERSEDED}`;
}

/**
 * A result's head with its changed lines cut to their first `KEPT_CHANGES` characters: the rest
 * only pointed into the snapshot it loses.
 */
function shortenChanges(head: string) {
  const lines = head.split("\n");
  const start = lines.indexOf(EFFECT_LINES.changed);
  if (start < 0) return head;
  let end = start + 1;
  while (end < lines.length && /^\s*- /u.test(lines[end]!)) end++;
  const kept: string[] = [];
  let size = 0;
  for (const line of lines.slice(start + 1, end)) {
    if (size + line.length + 1 > KEPT_CHANGES) break;
    kept.push(line);
    size += line.length + 1;
  }
  const cut = end - start - 1 - kept.length;
  // The note that more changes are in the snapshot follows the lines, and goes with it.
  const rest = lines.slice(end).filter((line) => !/^\[\d+ more changed lines are in/u.test(line));
  return [
    ...lines.slice(0, start + 1),
    ...kept,
    ...(cut || rest.length < lines.length - end
      ? ["[More changes were listed with the snapshot that was removed.]"]
      : []),
    ...rest,
  ].join("\n");
}

function replaceText(messages: AgentMessage[], located: Located, text: string) {
  const message = messages[located.message]!;
  const parts = (content: (TextContent | ImageContent)[]) =>
    content.map((part, at) =>
      at === located.part && part.type === "text" ? { ...part, text } : part,
    );
  if (message.role === "user")
    messages[located.message] =
      located.part < 0 || typeof message.content === "string"
        ? { ...message, content: text }
        : { ...message, content: parts(message.content) };
  else if (message.role === "toolResult")
    messages[located.message] = { ...message, content: parts(message.content) };
}

/**
 * Which page and which part of it a snapshot shows: the address its result names, and the part a
 * long page's later parts are marked with (none on its first).
 */
function shownPart(text: string) {
  const at = text.lastIndexOf(SNAPSHOT_MARKER);
  const head = at < 0 ? text : text.slice(0, at);
  const url = [...head.matchAll(/^Page: .* <(\S+)>$/gmu)].at(-1)?.[1];
  const part = /^\[Part (\d+) of the page\]/mu.exec(text.slice(at + SNAPSHOT_MARKER.length))?.[1];
  // An action's result says what it did to the page; a read of a part does not.
  const acted = [EFFECT_LINES.changed, EFFECT_LINES.navigated].some((line) =>
    head.split("\n").includes(line),
  );
  const tabs = head.slice(head.lastIndexOf("\nTabs:\n") + 1);
  const tab = /^\* \[(\d+)\]/mu.exec(tabs)?.[1];
  return { url, tab, part: Number(part ?? 0), acted };
}

/**
 * Whether a later snapshot supersedes `earlier`: one of another page, of the same part of the
 * same page, or an action's result on the same page, after which every earlier part is out of
 * date. Reading another part of the same page does not: it is the rest of what the agent is reading.
 * When reading part 1 of a long page removed part 0, the agent alternated between the two 36 times
 * and never reported (live comparison 2026-11-22T12-13-52.165Z, Fox Sports' MLS standings).
 */
function supersedes(later: ReturnType<typeof shownPart>, earlier: ReturnType<typeof shownPart>) {
  return (
    later.tab === earlier.tab &&
    (later.url !== earlier.url || later.part === earlier.part || later.acted)
  );
}

/**
 * `messages` with superseded snapshots over `KEPT_SNAPSHOT` characters left out: all those
 * superseded so far, each time the ones not yet left out pass `budget` characters together.
 */
export function collapseSupersededSnapshots(
  messages: AgentMessage[],
  budget = STALE_SNAPSHOTS,
): AgentMessage[] {
  const snapshots = snapshotsIn(messages);
  let current: ReturnType<typeof shownPart> | undefined;
  const parts = snapshots.map((snapshot) => {
    if (snapshot.text.includes(SNAPSHOT_MARKER)) current = shownPart(snapshot.text);
    // Find results carry page lines only; they belong to the last observed tab and URL.
    return current ?? shownPart(snapshot.text);
  });
  const size = (snapshot: Located) =>
    snapshot.text.length - snapshot.text.lastIndexOf(SNAPSHOT_MARKER);
  /** Whether the snapshot at `later` supersedes the one (or the find) at `earlier`. */
  const outdates = (later: number, earlier: number) =>
    snapshots[later]!.text.includes(SNAPSHOT_MARKER) &&
    (snapshots[earlier]!.text.includes(SNAPSHOT_MARKER)
      ? supersedes(parts[later]!, parts[earlier]!)
      : parts[later]!.tab === parts[earlier]!.tab &&
        (parts[later]!.url !== parts[earlier]!.url || parts[later]!.acted));
  // Replays the history one result at a time, as the requests before this one were made, so a
  // cut an earlier request made stays made and nothing else before the newest result changes.
  const stale = new Set<number>();
  const cut = new Set<number>();
  let waiting = 0;
  for (let later = 1; later < snapshots.length; later++) {
    for (let earlier = 0; earlier < later; earlier++) {
      if (stale.has(earlier) || size(snapshots[earlier]!) <= KEPT_SNAPSHOT) continue;
      if (!outdates(later, earlier)) continue;
      stale.add(earlier);
      waiting += size(snapshots[earlier]!);
    }
    if (waiting > budget) {
      for (const index of stale) cut.add(index);
      waiting = 0;
    }
  }
  if (!cut.size) return messages;
  const result = [...messages];
  for (const index of cut) replaceText(result, snapshots[index]!, stub(snapshots[index]!.text));
  return result;
}

const LEFT_OUT: TextContent = {
  type: "text",
  text: "[Screenshot left out to keep the request small. Take a new screenshot to see the page.]",
};

/** `messages` with every tool result's screenshot but the newest `keep` replaced by a line saying so. */
export function keepNewestScreenshots(messages: AgentMessage[], keep = SCREENSHOTS_IN_CONTEXT) {
  let kept = 0;
  return messages
    .toReversed()
    .map((message): AgentMessage => {
      if (message.role !== "toolResult" || !message.content.some((part) => part.type === "image"))
        return message;
      return {
        ...message,
        content: message.content
          .toReversed()
          .map((part) => (part.type !== "image" || kept++ < keep ? part : LEFT_OUT))
          .toReversed(),
      };
    })
    .toReversed();
}

/** What a request carries of `messages`; `budget` is the stale snapshots' (`STALE_SNAPSHOTS`). */
export function requestHistory(messages: AgentMessage[], budget = STALE_SNAPSHOTS) {
  let images = 0;
  for (const message of messages)
    if (message.role === "toolResult")
      for (const part of message.content) if (part.type === "image") images++;
  const keep =
    images <= SCREENSHOTS_IN_CONTEXT
      ? images
      : SCREENSHOT_PAIR + ((images - SCREENSHOT_PAIR) % SCREENSHOT_BATCH);
  return collapseSupersededSnapshots(
    images === keep ? messages.slice() : keepNewestScreenshots(messages, keep),
    budget,
  );
}

/**
 * `messages` with only the newest page snapshot: every other snapshot and page_find result is
 * replaced by the line saying so, and every screenshot left out. A request carries this once
 * the whole history no longer fits the model's context window.
 */
export function newestPageHistory(messages: AgentMessage[]) {
  const snapshots = snapshotsIn(messages);
  const newest = snapshots.findLast((snapshot) => snapshot.text.includes(SNAPSHOT_MARKER));
  const result = keepNewestScreenshots(messages, 0);
  for (const snapshot of snapshots)
    if (snapshot !== newest) replaceText(result, snapshot, stub(snapshot.text));
  return result;
}

/**
 * What a request carries of the agent's history. Every page tool result ends with the page's
 * snapshot; once a later result shows the page again, an earlier snapshot of more than
 * `KEPT_SNAPSHOT` characters leaves the request, replaced by a line saying so. Only the newest
 * `SCREENSHOTS_IN_CONTEXT` screenshots stay as images.
 *
 * What is cut follows from the history alone, so the same history always gives the same request,
 * and a request begins with the previous one up to the snapshot the newest result supersedes,
 * which keeps the provider's prompt cache valid for everything before it. Quiet's runtime kept
 * superseded snapshots until they passed a budget of 40,000 to 150,000 characters and then cut
 * them all at once; on Online-Mind2Web's pages (a median 16,000 characters) that kept several
 * stale pages in every request and rewrote the request from its first page at every cut. The
 * benchmark's tool loop cut each as soon as it was superseded (round 5), and this does the same.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { EFFECT_LINES, SNAPSHOT_MARKER, SUPERSEDED } from "../page";

/** A superseded snapshot of at most this many characters stays: it costs little. */
export const KEPT_SNAPSHOT = 4_000;

/** Enough to compare the page before and after a visual action. */
export const SCREENSHOTS_IN_CONTEXT = 2;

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
        (part.text.includes(SNAPSHOT_MARKER) || message.toolName === "page_find")
      )
        found.push({ message: index, part: at, text: part.text });
    });
  });
  return found;
}

/** The text with its snapshot replaced by the superseded line. */
function stub(text: string) {
  const at = text.lastIndexOf(SNAPSHOT_MARKER);
  return at < 0
    ? `[Older page_find result removed. Refs remain valid as evidenceRefs. Find the text again if needed.]`
    : `${text.slice(0, at)}${SNAPSHOT_MARKER}${SUPERSEDED}`;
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

/** `messages` with every superseded snapshot over `KEPT_SNAPSHOT` characters left out. */
export function collapseSupersededSnapshots(messages: AgentMessage[]): AgentMessage[] {
  const snapshots = snapshotsIn(messages);
  let current: ReturnType<typeof shownPart> | undefined;
  const parts = snapshots.map((snapshot) => {
    if (snapshot.text.includes(SNAPSHOT_MARKER)) current = shownPart(snapshot.text);
    // Find results carry page lines only; they belong to the last observed tab and URL.
    return current ?? shownPart(snapshot.text);
  });
  const cut = snapshots.filter(
    (snapshot, index) =>
      snapshot.text.length - snapshot.text.lastIndexOf(SNAPSHOT_MARKER) > KEPT_SNAPSHOT &&
      snapshots
        .slice(index + 1)
        .some(
          (later, offset) =>
            later.text.includes(SNAPSHOT_MARKER) &&
            (snapshot.text.includes(SNAPSHOT_MARKER)
              ? supersedes(parts[index + 1 + offset]!, parts[index]!)
              : parts[index + 1 + offset]!.tab === parts[index]!.tab &&
                (parts[index + 1 + offset]!.url !== parts[index]!.url ||
                  parts[index + 1 + offset]!.acted)),
        ),
  );
  if (!cut.length) return messages;
  const result = [...messages];
  for (const snapshot of cut) replaceText(result, snapshot, stub(snapshot.text));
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

/** What a request carries of `messages`. */
export function requestHistory(messages: AgentMessage[]) {
  return collapseSupersededSnapshots(keepNewestScreenshots(messages));
}

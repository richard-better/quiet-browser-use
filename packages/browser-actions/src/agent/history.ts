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
import type { ModelMessage, ToolResultPart } from "ai";
import { EFFECT_LINES, SNAPSHOT_MARKER, SUPERSEDED } from "../page";

/** A superseded snapshot of at most this many characters stays: it costs little. */
export const KEPT_SNAPSHOT = 4_000;

/** Enough to compare the page before and after a visual action. */
export const SCREENSHOTS_IN_CONTEXT = 2;

type Part = { type: string; text?: string; mediaType?: string };

/** The text a tool result or user part carries, and how to put an edited one back. */
type Located = {
  message: number;
  part: number;
  item?: number;
  text: string;
};

/** Every text in the history that carries a page snapshot, oldest first. */
function snapshotsIn(messages: readonly ModelMessage[]): Located[] {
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
    if (message.role !== "tool") return;
    message.content.forEach((part, at) => {
      if (part.type !== "tool-result") return;
      const { output } = part;
      if (
        output.type === "text" &&
        (output.value.includes(SNAPSHOT_MARKER) || part.toolName === "page_find")
      )
        found.push({ message: index, part: at, text: output.value });
      if (output.type === "content")
        output.value.forEach((item, position) => {
          if (item.type === "text" && item.text.includes(SNAPSHOT_MARKER))
            found.push({ message: index, part: at, item: position, text: item.text });
        });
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

function replaceText(messages: ModelMessage[], located: Located, text: string) {
  const message = messages[located.message]!;
  if (message.role === "user") {
    messages[located.message] =
      located.part < 0
        ? { ...message, content: text }
        : {
            ...message,
            content: (message.content as Exclude<typeof message.content, string>).map((part, at) =>
              at === located.part && part.type === "text" ? { ...part, text } : part,
            ),
          };
    return;
  }
  if (message.role !== "tool") return;
  messages[located.message] = {
    ...message,
    content: message.content.map((part, at) => {
      if (at !== located.part || part.type !== "tool-result") return part;
      const { output } = part;
      if (output.type === "text") return { ...part, output: { ...output, value: text } };
      if (output.type === "content")
        return {
          ...part,
          output: {
            ...output,
            value: output.value.map((item, position) =>
              position === located.item && item.type === "text" ? { ...item, text } : item,
            ),
          },
        } satisfies ToolResultPart;
      return part;
    }),
  };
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
export function collapseSupersededSnapshots(messages: ModelMessage[]): ModelMessage[] {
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

const isImage = (part: Part) =>
  part.type === "file" && part.mediaType?.startsWith("image/") === true;

/** `messages` with every screenshot but the newest `keep` replaced by a line saying it was left out. */
export function keepNewestScreenshots(messages: ModelMessage[], keep = SCREENSHOTS_IN_CONTEXT) {
  let kept = 0;
  return messages
    .toReversed()
    .map((message): ModelMessage => {
      if (message.role !== "tool") return message;
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "tool-result" || part.output.type !== "content") return part;
          const { value } = part.output;
          if (!value.some(isImage)) return part;
          return {
            ...part,
            output: {
              ...part.output,
              value: value.map((item) => {
                if (!isImage(item)) return item;
                if (kept++ < keep) return item;
                return {
                  type: "text" as const,
                  text: "[Screenshot left out to keep the request small. Take a new screenshot to see the page.]",
                };
              }),
            },
          };
        }),
      };
    })
    .toReversed();
}

/** What a request carries of `messages`. */
export function requestHistory(messages: ModelMessage[]) {
  return collapseSupersededSnapshots(keepNewestScreenshots(messages));
}

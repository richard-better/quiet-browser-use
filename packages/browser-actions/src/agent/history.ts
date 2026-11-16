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
import { SNAPSHOT_MARKER, SUPERSEDED } from "../page";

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
      if (output.type === "text" && output.value.includes(SNAPSHOT_MARKER))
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
  return `${text.slice(0, at)}${SNAPSHOT_MARKER}${SUPERSEDED}`;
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

/** `messages` with every superseded snapshot over `KEPT_SNAPSHOT` characters left out. */
export function collapseSupersededSnapshots(messages: ModelMessage[]): ModelMessage[] {
  const snapshots = snapshotsIn(messages);
  const cut = snapshots
    .slice(0, -1)
    .filter(
      (snapshot) =>
        snapshot.text.length - snapshot.text.lastIndexOf(SNAPSHOT_MARKER) > KEPT_SNAPSHOT,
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

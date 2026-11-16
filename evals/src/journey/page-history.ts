/**
 * Superseded page text leaves the tool loop's requests as soon as it is superseded: once a later
 * observation of the same tab shows page text, an earlier page's text becomes a line saying so.
 * A page is what the model reads at most once, as the competitors' agents read a page: they print
 * the slice they want and never see the whole page again. A small text (a search's lines, one
 * element's subtree) stays, since the model asked for exactly that and it costs little.
 *
 * What is cut follows from the history alone, so the same history always gives the same request.
 * A request therefore begins with the previous one up to the page that the newest observation
 * supersedes, the only earlier tool result that changes, which keeps the provider's prompt cache
 * valid for everything before it. Round 2 kept superseded pages until they passed a budget of up
 * to 150,000 characters and then cut them all at once; on Online-Mind2Web's pages (a median
 * 16,000 characters, up to 45,000) that kept several stale pages in every request and rewrote the
 * request from its first page at every cut. The trace keeps every observation.
 */
import type { ModelMessage, ToolResultPart } from "ai";

/** Page text of at most this many characters stays in the request after it is superseded. */
export const KEPT_TEXT = 4_000;

export const SUPERSEDED =
  "[Page text left out to keep the request small; a later observation supersedes it. Observe the tab again to read it.]";

type Presented = {
  tab?: string;
  observation?: {
    id?: string;
    text?: string;
    textUnchangedFrom?: string;
    changes?: { baseline?: string };
  };
};

/** The presented result a tool result part carries, and how to put an edited one back. */
function presentedOf(part: ToolResultPart) {
  const { output } = part;
  if (output.type === "json") {
    return {
      presented: output.value as Presented | null,
      replace: (value: Presented): ToolResultPart => ({
        ...part,
        output: { ...output, value: value as typeof output.value },
      }),
    };
  }
  if (output.type === "content") {
    const at = output.value.findIndex((item) => item.type === "text");
    const item = output.value[at];
    if (item?.type !== "text") return undefined;
    let presented: Presented;
    try {
      presented = JSON.parse(item.text) as Presented;
    } catch {
      return undefined;
    }
    return {
      presented,
      replace: (value: Presented): ToolResultPart => ({
        ...part,
        output: {
          ...output,
          value: output.value.map((entry, index) =>
            index === at ? { ...item, text: JSON.stringify(value) } : entry,
          ),
        },
      }),
    };
  }
  return undefined;
}

type Snapshot = { message: number; part: number; tab?: string; id?: string; size: number };

/**
 * `messages` with superseded page text left out. An observation that a later one says its text is
 * unchanged from, or is the baseline of its changes, keeps its text: the later one shows none of
 * its own.
 */
export function collapseSupersededPages(messages: ModelMessage[]): ModelMessage[] {
  const snapshots: Snapshot[] = [];
  const referenced = new Set<string>();
  messages.forEach((message, index) => {
    if (message.role !== "tool") return;
    message.content.forEach((part, at) => {
      if (part.type !== "tool-result") return;
      const presented = presentedOf(part)?.presented;
      const observation = presented?.observation;
      if (!observation) return;
      if (observation.textUnchangedFrom) referenced.add(observation.textUnchangedFrom);
      if (observation.changes?.baseline) referenced.add(observation.changes.baseline);
      if (typeof observation.text === "string")
        snapshots.push({
          message: index,
          part: at,
          tab: presented.tab,
          id: observation.id,
          size: observation.text.length,
        });
    });
  });
  const cut = snapshots.filter(
    (snapshot, index) =>
      snapshot.size > KEPT_TEXT &&
      (snapshot.id === undefined || !referenced.has(snapshot.id)) &&
      snapshots.slice(index + 1).some((later) => later.tab === snapshot.tab),
  );
  if (!cut.length) return messages;
  const result = [...messages];
  for (const snapshot of cut) {
    const message = result[snapshot.message]!;
    if (message.role !== "tool") continue;
    result[snapshot.message] = {
      ...message,
      content: message.content.map((part, at) => {
        if (at !== snapshot.part || part.type !== "tool-result") return part;
        const found = presentedOf(part)!;
        const presented = found.presented!;
        return found.replace({
          ...presented,
          observation: { ...presented.observation, text: SUPERSEDED },
        });
      }),
    };
  }
  return result;
}

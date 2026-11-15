/**
 * Superseded page text leaves the tool loop's requests, as it leaves Quiet's runtime requests
 * (`pageHistoryRequest` in `packages/runtime/src/features/browser/page-history.ts`): an
 * observation stays in full until the superseded ones together pass a budget, then all but the
 * newest are cut down to a line saying so. What is cut follows from the history alone, so the same
 * history always gives the same request, and between collapses each request begins with the whole
 * previous one, which keeps the provider's prompt cache valid. The trace keeps every observation.
 */
import type { ModelMessage, ToolResultPart } from "ai";

/** Superseded page text stays in the request until it passes the larger of this and twice the newest. */
const MIN_BUDGET = 40_000;
/** The budget never grows past this. */
const MAX_BUDGET = 150_000;

/** Characters of superseded page text a request may carry, given the newest page text's size. */
export function collapseBudget(latest: number) {
  return Math.min(MAX_BUDGET, Math.max(MIN_BUDGET, 2 * latest));
}

export const SUPERSEDED =
  "[Page text left out to keep the request small; a later observation supersedes it. Observe the tab again to read it.]";

type Presented = {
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

type Snapshot = { message: number; part: number; id?: string; size: number };

/**
 * `messages` with superseded page text left out once it passes `budget`. An observation that a
 * later one says its text is unchanged from, or is the baseline of its changes, keeps its text:
 * the later one shows none of its own.
 */
export function collapseSupersededPages(
  messages: ModelMessage[],
  budget: (latest: number) => number = collapseBudget,
): ModelMessage[] {
  const snapshots: Snapshot[] = [];
  const referenced = new Set<string>();
  messages.forEach((message, index) => {
    if (message.role !== "tool") return;
    message.content.forEach((part, at) => {
      if (part.type !== "tool-result") return;
      const observation = presentedOf(part)?.presented?.observation;
      if (!observation) return;
      if (observation.textUnchangedFrom) referenced.add(observation.textUnchangedFrom);
      if (observation.changes?.baseline) referenced.add(observation.changes.baseline);
      if (typeof observation.text === "string")
        snapshots.push({
          message: index,
          part: at,
          id: observation.id,
          size: observation.text.length,
        });
    });
  });
  let collapsed = 0;
  let visible = 0;
  snapshots.forEach((snapshot, index) => {
    if (index === 0) return;
    visible += snapshots[index - 1]!.size;
    if (visible > budget(snapshot.size)) {
      collapsed = index;
      visible = 0;
    }
  });
  const cut = snapshots
    .slice(0, collapsed)
    .filter((snapshot) => snapshot.id === undefined || !referenced.has(snapshot.id));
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

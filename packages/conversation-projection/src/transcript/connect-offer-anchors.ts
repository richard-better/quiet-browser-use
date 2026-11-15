import type { ChatTimelineRow } from "./chat-timeline";
import type { QuietTranscriptEntry } from "./types";

/** A pending connect offer and, when known, the tool call that made it. */
export type ConnectOfferAnchor = { offerId: string; toolCallId?: string };

function toolCallEntryIndex(entries: QuietTranscriptEntry[], toolCallId: string) {
  return entries.findIndex(
    ({ message, tools }) =>
      message.tool_call_id === toolCallId ||
      tools.some((block) =>
        block.kind === "activity"
          ? block.views.some((view) => view.call.id === toolCallId)
          : block.call.id === toolCallId,
      ),
  );
}

/**
 * Places each offer after the last row of the turn (user message up to the next user message)
 * that holds its tool call, so the card stays under the reply that pointed at it. Offers whose
 * tool call is not among the entries are left out; callers show those at the end.
 */
export function anchorConnectOffers<Offer extends ConnectOfferAnchor>(
  rows: ChatTimelineRow[],
  entries: QuietTranscriptEntry[],
  offers: Offer[],
) {
  const anchored = new Map<string, Offer[]>();
  for (const offer of offers) {
    if (!offer.toolCallId) continue;
    const called = toolCallEntryIndex(entries, offer.toolCallId);
    if (called < 0) continue;
    let turnStart = called;
    while (turnStart > 0 && entries[turnStart]?.message.role !== "user") turnStart--;
    let turnEnd = called;
    while (turnEnd + 1 < entries.length && entries[turnEnd + 1]?.message.role !== "user") turnEnd++;
    const userRowKey = rows.find((row) => row.kind === "message" && row.index === turnStart)?.key;
    const inTurn = (index: number) => index >= turnStart && index <= turnEnd;
    const rowsOfTurn = rows.filter((row) =>
      row.kind === "message"
        ? inTurn(row.index)
        : row.kind === "work" &&
          (row.parts.some((part) => inTurn(part.index)) ||
            (userRowKey !== undefined && row.key === `work:${userRowKey}`)),
    );
    const last = rowsOfTurn.at(-1);
    if (!last) continue;
    anchored.set(last.key, [...(anchored.get(last.key) ?? []), offer]);
  }
  return anchored;
}

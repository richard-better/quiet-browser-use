import type { DurableEntry } from "@quietlabs/durable-conversation/contracts";
import { z } from "zod";
import { conversationCards, type HistoryPage, type ConversationFrame } from "./frame";

const receiptSchema = z.object({
  lastReadEntryId: z.number().int().positive().nullable(),
  latestOutreachEntryId: z.number().int().positive().nullable().optional(),
});

const silentReportSchema = z.object({ delivered: z.object({ mode: z.literal("silent") }) });

/**
 * Whether an entry reaches out to the owner: a message from Quiet to them. A report delivered
 * silently is the thread's context, so it leaves the thread read.
 */
export function isOutreachEntry(entry: Pick<DurableEntry, "kind" | "data">) {
  return entry.kind === "quiet.owner-message" && !silentReportSchema.safeParse(entry.data).success;
}

/**
 * Attention comes exclusively from mounted Pi Durable authorities and actual owner outreach. Each
 * ask Quiet waits on is a question the owner has to answer; `questions` counts them.
 */
export function conversationAttention(
  frame: ConversationFrame,
  history: HistoryPage | undefined,
  questions: number,
) {
  const receipt = receiptSchema.safeParse(frame.documents["quiet.attention"]);
  const lastReadEntryId = receipt.success ? (receipt.data.lastReadEntryId ?? 0) : 0;
  const outreach = [...frame.view.entries, ...(history?.items ?? [])].filter(
    (entry) => entry.conversationId === frame.identity.conversationId && isOutreachEntry(entry),
  );
  const visibleOutreachEntryId = outreach.reduce((latest, entry) => Math.max(latest, entry.id), 0);
  const latestOutreachEntryId = Math.max(
    visibleOutreachEntryId,
    receipt.success ? (receipt.data.latestOutreachEntryId ?? 0) : 0,
  );
  const approval = conversationCards(frame).length > 0;
  const question = questions > 0;
  const unread = latestOutreachEntryId > lastReadEntryId;
  return {
    approval,
    question,
    unread,
    latestOutreachEntryId,
    visibleOutreachEntryId,
    waiting: approval || question || unread,
    reason: attentionReason({ approval, question, unread }),
  };
}

function attentionReason(waiting: { approval: boolean; question: boolean; unread: boolean }) {
  if (waiting.approval) return "An approval waiting";
  if (waiting.question) return "A question waiting";
  if (waiting.unread) return "A new message from Quiet";
  return undefined;
}

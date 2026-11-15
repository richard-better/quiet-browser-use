import { z } from "zod";
import {
  sameIdentity,
  threadTag,
  type QuietSessionClient,
  type QuietThreadRecords,
} from "./client";
import type { DurableConversationIdentity } from "@quietlabs/durable-conversation/contracts";

export function modelSelection(value: string) {
  const separator = value.indexOf("/");
  if (separator < 1 || separator === value.length - 1)
    throw new Error("Model must be provider/modelId.");
  return { provider: value.slice(0, separator), modelId: value.slice(separator + 1) };
}
export const reasoningSelection = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]);
/** Tool requests are committed assistant model content, including requests still executing. */
export function durableToolCalls(records: QuietThreadRecords) {
  return records.histories.flatMap(({ identity, entries }) =>
    entries.flatMap((entry) =>
      (entry.model ?? []).flatMap((message) =>
        message.role !== "assistant"
          ? []
          : message.content.flatMap((part) =>
              part.type === "toolCall"
                ? [
                    {
                      identity,
                      entryId: entry.id,
                      taskId: entry.byTaskId,
                      at: message.timestamp,
                      callId: part.id,
                      name: part.name,
                      input: part.arguments,
                    },
                  ]
                : [],
            ),
      ),
    ),
  );
}
export function durableReplies(records: QuietThreadRecords, identity: DurableConversationIdentity) {
  const replies = new Map<number, { taskId: number; at: number; text: string }>();
  for (const history of records.histories.filter((item) => sameIdentity(item.identity, identity)))
    for (const entry of history.entries)
      for (const message of entry.model ?? []) {
        if (message.role !== "assistant" || entry.byTaskId === undefined) continue;
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        if (text.trim())
          replies.set(entry.byTaskId, { taskId: entry.byTaskId, at: message.timestamp, text });
      }
  return [...replies.values()].sort((left, right) => left.at - right.at);
}
/** Operator evidence distinguishes actual owner receipts from scheduled and helper user inputs. */
export async function ownerActivity(client: QuietSessionClient) {
  const activity = z
    .object({
      now: z.number(),
      conversations: z.array(
        z.object({
          conversationKey: z.string(),
          conversationId: z.number().int().nonnegative(),
          lastActivityAt: z.number().nullable(),
        }),
      ),
      activeRuns: z.array(
        z.object({
          threadId: z.string(),
          title: z.string(),
          runId: z.string(),
          status: z.string(),
        }),
      ),
    })
    .parse(await client.get("/v1/durable/operator-activity"));
  const taggedKeys = new Set(
    (await client.catalog()).filter((item) => threadTag(item)).map((item) => item.conversationKey),
  );
  const taggedReferences = new Set(
    activity.conversations
      .filter((item) => taggedKeys.has(item.conversationKey))
      .map((item) => `${encodeURIComponent(item.conversationKey)}:${item.conversationId}`),
  );
  const liveTasks = activity.activeRuns.map((item) => ({
    ...item,
    tagged: taggedReferences.has(item.threadId),
  }));
  const ownerTimes = activity.conversations
    .filter((item) => !taggedKeys.has(item.conversationKey))
    .flatMap((item) => (item.lastActivityAt === null ? [] : [item.lastActivityAt]));
  const lastActivityAt = ownerTimes.length ? Math.max(...ownerTimes) : null;
  return {
    idleMinutes: lastActivityAt === null ? null : (activity.now - lastActivityAt) / 60_000,
    liveTasks,
    ownerRuns: liveTasks.filter((item) => !item.tagged).length,
  };
}

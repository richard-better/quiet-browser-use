/* eslint-disable anti-slop/no-conditional-empty-object-spread -- Legacy UI projections are normalized from validated Quiet records here, as in threads.ts. */
import { replyPreviewText } from "@quietlabs/generated-ui";
import type { QuietClientSnapshot } from "@quietlabs/contract";
import type { ChatMessage } from "../messages/messages";
import { quietAttachmentPath } from "../messages/attachment-path";
import { projectQuietMessageApprovalPolicy, projectQuietMessageAuthorship } from "./authorship";
import type { createQuietToolStatusResolver } from "./tool-status";

/** The records one conversation's messages are read from. */
export type ThreadMessageRecords = Pick<
  QuietClientSnapshot,
  "messages" | "runs" | "approvals" | "attachments"
>;
type Message = QuietClientSnapshot["messages"][number];
type ToolStatus = ReturnType<typeof createQuietToolStatusResolver>;

/** Quiet's newest saved reply as the plain words a list preview shows, without Markdown syntax. */
export function latestAssistantText(messages: readonly Message[]): string | undefined {
  const reply = messages.findLast(({ role }) => role === "assistant");
  return reply && replyPreviewText(reply.content);
}

/** Whether a run status is final. */
export function terminalRunStatus(status: string) {
  return ["completed", "failed", "cancelled"].includes(status);
}

/** The thread's newest run. */
export function latestThreadRun(records: Pick<QuietClientSnapshot, "runs">, threadId: string) {
  return records.runs
    .filter((run) => run.threadId === threadId)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** Messages in the order the conversation said them. */
export function messageOrder(left: Message, right: Message) {
  return (
    (left.sequence ?? left.createdAt) - (right.sequence ?? right.createdAt) ||
    left.createdAt - right.createdAt ||
    left.id.localeCompare(right.id)
  );
}

/**
 * A thread's saved records as chat messages, in order. A message the model is still generating
 * is not one of them: it shows once it is saved, whole.
 */
export function threadChatMessages(
  records: ThreadMessageRecords,
  threadId: string,
  toolStatus: ToolStatus,
): ChatMessage[] {
  return records.messages
    .filter(({ threadId: candidate }) => candidate === threadId)
    .sort(messageOrder)
    .map((message, index) => chatMessage(records, message, index, toolStatus));
}

function chatMessage(
  records: ThreadMessageRecords,
  message: Message,
  rowID: number,
  toolStatus: ToolStatus,
): ChatMessage {
  const authorship = projectQuietMessageAuthorship(message);
  const approvalPolicy = projectQuietMessageApprovalPolicy(records, message);
  const base = {
    role: message.role,
    content: message.content,
    timestamp: message.createdAt,
    message_id: message.id,
    row_id: rowID,
    reactions: message.reactions,
    ...(message.runId ? { run_id: message.runId } : {}),
    ...(message.steering ? { steering: true } : {}),
    ...(authorship ? { authorship } : {}),
    ...(message.memoryUpdate ? { memory_update: message.memoryUpdate } : {}),
    ...(message.compaction ? { compaction: message.compaction } : {}),
    ...(message.delivered ? { delivered: message.delivered } : {}),
    ...(message.refusedSend ? { refusedSend: message.refusedSend } : {}),
    ...(message.sentTo ? { sentTo: message.sentTo } : {}),
    ...(approvalPolicy ? { approval_policy: approvalPolicy } : {}),
  };
  if (message.kind === "thinking") return { ...base, content: "", reasoning: message.content };
  if (message.kind === "tool-start") {
    return {
      ...base,
      role: "assistant",
      tool_calls: [
        {
          ...(message.toolCallId ? { tid: message.toolCallId } : {}),
          ...(message.toolName ? { name: message.toolName } : {}),
          ...(message.toolInput === undefined ? {} : { args: message.toolInput }),
          status: toolStatus(message),
        },
      ],
    };
  }
  if (message.kind === "tool-update" || message.kind === "tool-end") {
    return {
      ...base,
      role: "tool",
      tool_call_id: message.toolCallId,
      is_error: message.isError,
      ...(message.browser ? { browser: message.browser } : {}),
      display_metadata: {
        phase: message.kind === "tool-end" ? "completed" : "running",
      },
    };
  }
  return {
    ...base,
    ...(message.isError ? { is_error: true } : {}),
    cards: message.cards,
    attachments: message.attachments.map((attachmentId) => {
      const attachment = records.attachments.find(({ id }) => id === attachmentId);
      return attachment
        ? {
            name: attachment.name,
            mime: attachment.mediaType,
            size: attachment.size,
            path: quietAttachmentPath(attachment.id),
            is_image: attachment.mediaType.startsWith("image/"),
          }
        : attachmentId;
    }),
  };
}

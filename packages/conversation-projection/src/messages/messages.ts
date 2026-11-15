import { z } from "zod";
import type { GeneratedUiBlock, MemoryUpdate, QuietMessageCard } from "@quietlabs/contract";
import type { BrowserDetails } from "@quietlabs/contract/browser-evidence";

export const jsonValueSchema = z.json();
export type JsonValue = z.infer<typeof jsonValueSchema>;

export const messageAttachmentDetailSchema = z.object({
  name: z.string().optional(),
  path: z.string().optional(),
  uri: z.string().optional(),
  mime: z.string().optional(),
  size: z.number().optional(),
  is_image: z.boolean().optional(),
});
export type MessageAttachmentDetail = z.infer<typeof messageAttachmentDetailSchema>;

export const messageAttachmentSchema = z.union([z.string(), messageAttachmentDetailSchema]);
export type MessageAttachment = z.infer<typeof messageAttachmentSchema>;

export type MessageReaction = {
  author?: string;
  emoji: string;
};

export type MessageAuthorship = {
  actor: "agent" | "external" | "quiet" | "human";
  actor_id?: string;
  certainty: "declared";
  label?: string;
  trigger: "composer" | "cron" | "delegation" | "internal_event" | "platform";
  trigger_id?: string;
  trigger_label?: string;
};

/** The slice of an approval's policy record worth carrying onto the transcript message that reports it. */
export type ChatMessageApprovalPolicy = {
  disposition?: "auto" | "ask" | "confirm" | "notify";
  escalation?: "ask" | "notify";
  reason?: string;
  reviewerDecision?: "approve" | "ask-user" | "deny";
};

export type ChatMessage = {
  role?: string;
  content?: string | JsonValue[];
  timestamp?: number;
  _ts?: number;
  message_id?: string;
  /** The run that produced this message; used to scope adjacent-reasoning merging to one run (#146). */
  run_id?: string;
  name?: string;
  tool_call_id?: string;
  tool_use_id?: string;
  is_error?: boolean;
  reasoning?: string;
  reasoning_details?: string;
  tool_calls?: JsonValue[];
  /** On a browser tool result: the browser facts its details carried, read by the work log. */
  browser?: BrowserDetails;
  attachments?: MessageAttachment[];
  _turnTps?: number | string;
  _turn_tps?: number | string;
  _btw?: boolean;
  _background?: boolean;
  _prompt?: string;
  display_kind?: string;
  display_metadata?: JsonValue;
  row_id?: number;
  reactions?: MessageReaction[];
  authorship?: MessageAuthorship;
  /** True on an owner message sent while Quiet was still working. */
  steering?: boolean;
  /** Things an agent message shows besides its text, such as the email it is about. */
  cards?: QuietMessageCard[];
  /** The interface blocks Quiet projected for the fences of an agent message. */
  ui?: GeneratedUiBlock[];
  /** What a background memory review changed; set on a system message with no text. */
  memory_update?: MemoryUpdate;
  /** How large Quiet's context was before and after the compaction this system message stands for. */
  compaction?: { tokensBefore?: number; tokensAfter?: number };
  /** Set on a report delivered into the thread from elsewhere, such as a schedule run's. */
  delivered?: {
    mode: string;
    sender: string;
    /** The sender's kind: a thread, background task, schedule or signal. */
    kind: string;
    /** The sender's id: the thread, background task, schedule or signal that sent it. */
    id: string;
    /** A wake into a pinned thread that also shows as a row in Chats until read. */
    sentToChats?: boolean;
  };
  /** A refused send this row holds for the owner's "Send to" action, and whether the owner sent it. */
  refusedSend?: { entryId: number; threadId: string; title: string; state: string };
  /** A message this thread sent to another thread, shown as a process line that opens the target. */
  sentTo?: { threadId: string; title: string };
  /** Present on a `kind: "approval"` message: the policy record that produced it. */
  approval_policy?: ChatMessageApprovalPolicy;
};

const messageContentSchema = z.union([
  z.string(),
  z
    .array(
      z.union([
        z.string(),
        z.object({ type: z.literal("text"), text: z.string() }).transform(({ text }) => text),
        z.json().transform(() => ""),
      ]),
    )
    .transform((parts) => parts.join("")),
  z.undefined().transform(() => ""),
]);

export function messageText(message: ChatMessage): string {
  return messageContentSchema.parse(message.content);
}

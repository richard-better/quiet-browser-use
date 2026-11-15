import {
  helperTabId,
  quietApprovalSchema,
  quietThreadDeliveryModeSchema,
  quietMessageCardSchema,
  quietThreadGoalSchema,
  quietThreadStartedFromSchema,
  quietConnectOfferInputSchema,
} from "@quietlabs/contract";
import { z } from "zod";
import type {
  DurableConversationIdentity,
  DurableConversationSnapshot,
  DurableEntry,
  DurableHistoryPage,
  DurableLiveState,
  DurableTaskGraph,
  DurableAttachmentReference,
  DurableInboxState,
} from "@quietlabs/durable-conversation/contracts";

export type AttachmentMap = Readonly<Record<string, readonly DurableAttachmentReference[]>>;
export { ROOT_CONVERSATION_ID } from "@quietlabs/durable-conversation/contracts";
export type { DurableConversationIdentity } from "@quietlabs/durable-conversation/contracts";
export function routeConversationId(value: number | string) {
  // SAFETY: the route number is validated here and matched to authenticated inventory before mounting.
  return z.coerce
    .number()
    .int()
    .positive()
    .parse(value) as DurableConversationIdentity["conversationId"];
}
export type HistoryPage = DurableHistoryPage & { readonly attachments?: AttachmentMap };

export interface ConversationFrame {
  readonly resourceStopping?: boolean;
  readonly identity: DurableConversationIdentity;
  readonly subscriptionId: string;
  readonly sequence: number;
  readonly view: DurableConversationSnapshot;
  readonly tasks: DurableTaskGraph;
  readonly documents: Readonly<Record<string, DurableConversationSnapshot["docs"][string] | null>>;
  readonly attachments?: AttachmentMap;
}

export function sameConversation(a: DurableConversationIdentity, b: DurableConversationIdentity) {
  return (
    a.ownerId === b.ownerId &&
    a.datasetId === b.datasetId &&
    a.conversationKey === b.conversationKey &&
    a.conversationId === b.conversationId
  );
}

export function conversationIdentity(
  identity: DurableConversationIdentity,
): DurableConversationIdentity {
  return {
    ownerId: identity.ownerId,
    datasetId: identity.datasetId,
    conversationKey: identity.conversationKey,
    conversationId: identity.conversationId,
  };
}

export interface Bubble {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly reasoning: string;
  readonly entry?: DurableEntry;
  readonly messageIndex?: number;
  readonly cards?: readonly z.infer<typeof quietMessageCardSchema>[];
  readonly pending?: boolean;
  readonly reaction?: string;
  readonly source?: { conversationId: number; taskId: number };
  readonly attachments?: readonly DurableAttachmentReference[];
}

export interface WorkItem {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly failed: boolean;
}

function workPresentation(entries: readonly DurableEntry[]) {
  const items = new Map<string, WorkItem>();
  const pending = new Map<string, string>();
  for (const entry of entries)
    for (const message of entry.model ?? []) {
      if (message.role === "assistant") {
        for (const call of message.content.filter((part) => part.type === "toolCall")) {
          const id = "call:" + entry.id + ":" + call.id;
          pending.set(call.id, id);
          items.set(id, { id, title: call.name, text: "", failed: false });
        }
      } else if (message.role === "toolResult") {
        const id = pending.get(message.toolCallId) ?? "result:" + entry.id;
        pending.delete(message.toolCallId);
        items.set(id, {
          id,
          title: message.toolName,
          text: message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
          failed: message.isError,
        });
      }
    }
  return [...items.values()];
}

const ownerMessageSchema = z.object({
  content: z.string(),
  cards: z.array(quietMessageCardSchema).optional(),
  createdAt: z.number(),
  sourceConversationId: z.number(),
  sourceTaskId: z.number(),
});
const steeringAcknowledgementSchema = z.object({ summary: z.string(), createdAt: z.number() });

/** Model messages are the display source. Tool results remain work, not assistant bubbles. */
export function conversationPresentation(
  view: DurableConversationSnapshot,
  graph?: DurableTaskGraph,
  attachments?: AttachmentMap,
  documents?: ConversationFrame["documents"],
) {
  const bubbles: Bubble[] = [];
  const work = new Map<number, DurableEntry>();
  for (const entry of view.entries) {
    if (entry.kind === "quiet.owner-message") {
      const message = ownerMessageSchema.safeParse(entry.data);
      if (message.success)
        bubbles.push({
          id: `owner-message:${entry.id}`,
          role: "assistant",
          text: message.data.content,
          reasoning: "",
          entry,
          cards: message.data.cards,
          source: {
            conversationId: message.data.sourceConversationId,
            taskId: message.data.sourceTaskId,
          },
        });
    } else if (entry.kind === "quiet.steering-acknowledgement") {
      const acknowledgement = steeringAcknowledgementSchema.safeParse(entry.data);
      if (acknowledgement.success)
        bubbles.push({
          id: `steering:${entry.id}`,
          role: "assistant",
          text: acknowledgement.data.summary,
          reasoning: "",
          entry,
        });
    }
    for (const [index, message] of (entry.model ?? []).entries()) {
      if (message.role === "toolResult") {
        work.set(entry.id, entry);
        continue;
      }
      if (message.role !== "user" && message.role !== "assistant") continue;
      const content = message.content;
      const text = !Array.isArray(content)
        ? content
        : content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("");
      const reasoning = !Array.isArray(content)
        ? ""
        : content
            .filter((part) => part.type === "thinking")
            .map((part) => part.thinking)
            .join("");
      if (message.role === "user" || text || reasoning) {
        const bubble: Bubble = {
          id: `${entry.id}:${index}`,
          role: message.role,
          text,
          reasoning,
          entry,
          messageIndex: index,
        };
        const references = message.role === "user" ? attachments?.[entry.id] : undefined;
        bubbles.push(references ? { ...bubble, attachments: references } : bubble);
      }
      if (Array.isArray(content) && content.some((part) => part.type === "toolCall"))
        work.set(entry.id, entry);
    }
  }
  // SAFETY: built-in pi.live is the committed LiveDoc schema, transported without adaptation.
  const live = view.docs["pi.live"] as Readonly<DurableLiveState> | undefined;
  // SAFETY: pi.inbox is the upstream mounted InboxDoc, carried without adaptation.
  const inbox = view.docs["pi.inbox"] as Readonly<DurableInboxState> | undefined;
  const queued = (inbox?.items ?? []).flatMap((item) =>
    item.mode === "write"
      ? []
      : [
          {
            id: item.id,
            mode: item.mode,
            text: !Array.isArray(item.content)
              ? item.content
              : item.content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(""),
          },
        ],
  );
  const partial = live?.generation?.message;
  if (partial) {
    bubbles.push({
      id: `partial:${live.run?.taskId ?? view.conversation.id}`,
      role: "assistant",
      pending: true,
      text: partial.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
      reasoning: partial.content
        .filter((part) => part.type === "thinking")
        .map((part) => part.thinking)
        .join(""),
    });
  }
  const reactionDocument =
    documents && Object.hasOwn(documents, "quiet.reactions")
      ? documents["quiet.reactions"]
      : view.docs["quiet.reactions"];
  const reactions = reactionDocument
    ? z.object({ messages: z.record(z.string(), z.string()) }).parse(reactionDocument).messages
    : {};
  return {
    bubbles: bubbles.map((bubble) =>
      reactions[bubble.id] ? { ...bubble, reaction: reactions[bubble.id] } : bubble,
    ),
    queued,
    work: [...work.values()],
    workItems: workPresentation([...work.values()]),
    tools: live?.tools ?? [],
    compactions: live?.compactions ?? [],
    activity: Object.values(graph?.tasks ?? {}),
    busy: live?.run !== undefined,
    settings: view.docs["pi.agent"],
    usage: view.docs["pi.usage"],
  };
}

const approvalDocumentSchema = z.object({
  value: z
    .object({
      phase: z.enum(["owner", "answered"]),
      taskId: z.number(),
      card: quietApprovalSchema,
    })
    .nullable(),
});

/** Explicit task document mounts supply cards, including waits created after the initial attachment. */
const asksDocumentSchema = z.object({
  asks: z.record(
    z.string(),
    z.object({
      message: z.string(),
      questions: z.array(
        z.object({
          question: z.string(),
          choices: z.array(z.string()).optional(),
          multiSelect: z.literal(true).optional(),
          default: z.string().optional(),
        }),
      ),
      askedAt: z.number(),
      answered: z.literal(true).optional(),
    }),
  ),
});

/** The asks of a conversation that wait for the owner's answer, oldest first. */
export function conversationOpenAsks(frame: ConversationFrame) {
  const document = asksDocumentSchema.safeParse(frame.documents["quiet.asks"]);
  if (!document.success) return [];
  return Object.entries(document.data.asks)
    .filter(([, ask]) => !ask.answered)
    .map(([id, ask]) => ({ id, ...ask }))
    .sort((left, right) => left.askedAt - right.askedAt);
}

export function conversationCards(frame: ConversationFrame) {
  return Object.entries(frame.documents).flatMap(([documentId, document]) => {
    const parsed = approvalDocumentSchema.safeParse(document);
    const wait = parsed.success ? parsed.data.value : null;
    if (wait?.phase !== "owner") return [];
    const task = frame.tasks.tasks[wait.taskId];
    if (
      !task ||
      task.id !== wait.taskId ||
      task.abortRequested ||
      task.state.status === "completing"
    )
      return [];
    return [{ documentId, taskId: wait.taskId, ...wait.card }];
  });
}

const childAssignmentSchema = z.object({
  value: z
    .object({
      /** The id the model knows the helper by. */
      id: z.string(),
      coordinatorTaskId: z.number().int().positive(),
      parentConversationId: z.number().int().positive(),
      childConversationId: z.number().int().positive(),
      title: z.string(),
      task: z.string(),
      background: z.boolean().optional(),
      /** Set for Quiet's own specialized work, such as titling the conversation. */
      purpose: z.string().optional(),
      role: z.object({
        name: z.string(),
        access: z.enum(["public", "owner"]),
        tools: z.array(z.string()).nullable(),
        model: z.string().nullable(),
        thinking: z.string().nullable(),
      }),
      scope: z.object({ workspace: z.string() }),
    })
    .nullable(),
});
const childStateSchema = z.object({
  status: z.enum(["running", "waiting", "reported", "stopped"]),
  stopReason: z.string().optional(),
  reports: z.array(
    z.object({
      invocationId: z.string(),
      value: z.object({
        status: z.enum(["done", "blocked", "needs_decision", "needs_owner"]),
        answer: z.string(),
        evidence: z.array(z.string()).optional(),
      }),
      delivered: z.boolean(),
      handled: z.boolean().optional(),
      /** Where the report landed in the thread it was sent to, once it has. */
      delivery: z
        .object({
          entryId: z.number().int().positive(),
          mode: quietThreadDeliveryModeSchema,
          /** The thread's key, when it landed in a thread opened for it rather than its home. */
          threadId: z.string().min(1).optional(),
        })
        .optional(),
    }),
  ),
});

const browserBindingSchema = z.object({ tab: z.string().min(1).nullable() });

/** Child detail is derived from explicit document mounts, including terminal children. */
export function conversationChildren(frame: ConversationFrame) {
  return Object.entries(frame.documents).flatMap(([key, document]) => {
    const match = /^child:(\d+):assignment$/u.exec(key);
    if (!match) return [];
    const assignment = childAssignmentSchema.safeParse(document);
    const state = childStateSchema.safeParse(frame.documents[`child:${match[1]}:state`]);
    const value = assignment.success ? assignment.data.value : null;
    if (
      !value ||
      !state.success ||
      value.childConversationId !== Number(match[1]) ||
      value.parentConversationId !== frame.identity.conversationId
    )
      return [];
    const coordinator = frame.tasks.tasks[value.coordinatorTaskId];
    const tab = browserBindingSchema.safeParse(frame.documents[`child:${match[1]}:browser-binding`])
      .data?.tab;
    return [
      {
        ...value,
        ...state.data,
        /** The tab it holds, as its parent's browser lists it. */
        tabs: tab ? [helperTabId(value.childConversationId, tab)] : [],
        canStop: Boolean(
          coordinator && !coordinator.abortRequested && coordinator.state.status !== "completing",
        ),
      },
    ];
  });
}

/**
 * The purpose Quiet gave the work its own conversation was started for, such as titling a chat;
 * absent for a helper or background task the owner's work started.
 */
export function childPurpose(frame: ConversationFrame) {
  const assignment = childAssignmentSchema.safeParse(frame.documents["quiet.child-assignment"]);
  const value = assignment.success ? assignment.data.value : null;
  if (!value || value.childConversationId !== frame.identity.conversationId) return undefined;
  return value.purpose;
}

/**
 * The title a helper or background task was started with, from its own assignment. Needs no
 * state, so it holds for a conversation whose state the frame does not carry.
 */
export function helperTitle(frame: ConversationFrame) {
  const assignment = childAssignmentSchema.safeParse(frame.documents["quiet.child-assignment"]);
  const value = assignment.success ? assignment.data.value : null;
  if (
    !value ||
    value.purpose !== undefined ||
    value.childConversationId !== frame.identity.conversationId
  )
    return undefined;
  return value.title || undefined;
}

/** The assignment and state of the frame's own conversation, when a parent started it. */
export function conversationAssignment(frame: ConversationFrame) {
  const assignment = childAssignmentSchema.safeParse(frame.documents["quiet.child-assignment"]);
  const state = childStateSchema.safeParse(frame.documents["quiet.child-state"]);
  const value = assignment.success ? assignment.data.value : null;
  if (!value || !state.success || value.childConversationId !== frame.identity.conversationId)
    return undefined;
  return { ...value, ...state.data };
}

const ownerThreadSchema = z.object({ startedFrom: quietThreadStartedFromSchema.optional() });

/** What started a thread Quiet started on its own, as its `quiet.owner-thread` record names it. */
export function ownerThreadStartedFrom(record: ConversationFrame["documents"][string] | undefined) {
  return ownerThreadSchema.safeParse(record).data?.startedFrom;
}

export function conversationStartedFrom(frame: ConversationFrame | undefined) {
  return ownerThreadStartedFrom(frame?.documents["quiet.owner-thread"]);
}

const goalSchema = z.object({ value: quietThreadGoalSchema.nullable() });
export function conversationGoal(frame: ConversationFrame) {
  const goal = goalSchema.safeParse(frame.documents["quiet.goal"]);
  return goal.success ? goal.data.value : null;
}

const feedbackSchema = z.object({
  notes: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      createdAt: z.number(),
      messageId: z.string().optional(),
    }),
  ),
});
export function conversationFeedback(frame: ConversationFrame) {
  const feedback = feedbackSchema.safeParse(frame.documents["quiet.feedback"]);
  return feedback.success ? feedback.data.notes : [];
}

const agentSchema = z.object({
  model: z.object({ provider: z.string(), modelId: z.string() }).nullable().optional(),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).nullable().optional(),
  cwd: z.string().nullable().optional(),
});
export function conversationAgent(frame: ConversationFrame) {
  const value = frame.view.docs["pi.agent"];
  return value ? agentSchema.parse(value) : undefined;
}
export function durableThinkingLevel(value: string) {
  return z
    .enum(["off", "minimal", "low", "medium", "high", "xhigh"])
    .parse(value === "none" ? "off" : value);
}

const connectionOffersSchema = z.object({
  offers: z.record(
    z.string(),
    z.object({
      taskId: z.number().int().positive().safe(),
      input: quietConnectOfferInputSchema,
      status: z.enum(["pending", "connected", "declined", "failed"]),
      createdAt: z.number().int().nonnegative(),
    }),
  ),
});
export function conversationConnectionOffers(frame: ConversationFrame) {
  const document = frame.documents["quiet.connection-offers"];
  if (!document) return [];
  return Object.entries(connectionOffersSchema.parse(document).offers)
    .filter(([, offer]) => offer.status === "pending")
    .map(([offerId, offer]) => ({ offerId, toolCallId: String(offer.taskId), ...offer.input }));
}

const browserHandoffSchema = z.object({
  value: z
    .object({
      namespace: z.string(),
      taskId: z.number().int().positive().safe(),
      conversationId: z.number().int().positive().safe(),
      handoff: z.object({
        id: z.string(),
        generation: z.number().int().nonnegative().safe(),
        tab: z.string(),
        url: z.string(),
        reason: z.string(),
      }),
      deadlineAt: z.number().int().nonnegative().safe(),
      decision: z.enum(["resumed", "declined"]).nullable(),
      requestId: z.string().nullable(),
    })
    .nullable(),
});
export function conversationBrowserHandoffs(frame: ConversationFrame) {
  return Object.entries(frame.documents).flatMap(([kind, document]) => {
    const match = /^browser-handoff:(\d+)$/u.exec(kind);
    if (!match || !document) return [];
    const value = browserHandoffSchema.parse(document).value;
    if (!value || value.decision !== null || value.taskId !== Number(match[1])) return [];
    const task = frame.tasks.tasks[value.taskId];
    if (
      !task ||
      task.conversationId !== value.conversationId ||
      task.abortRequested ||
      task.state.status === "completing"
    )
      return [];
    return [{ ...value, conversationKey: frame.identity.conversationKey }];
  });
}

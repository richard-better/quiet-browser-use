import { z } from "zod";
import { createHash } from "node:crypto";
import { ROOT_CONVERSATION_ID } from "@quietlabs/durable-conversation/contracts";
import type {
  DurableAttachmentReference,
  DurableConversationCommand,
  DurableConversationIdentity,
  DurableConversationSummary,
  DurableDatasetIdentity,
  DurableEntry,
  DurableFirstInput,
  DurableHistoryPage,
  DurableInboxState,
  DurableLiveState,
} from "@quietlabs/durable-conversation/contracts";
import {
  conversationCards,
  conversationOpenAsks,
  runningAskWaits,
  type ConversationFrame,
} from "@quietlabs/conversation-projection/conversation";
import { wireFrameSchema, wireHistorySchema } from "@quietlabs/conversation-projection/wire";
import type { QuietRequest, QuietTransport } from "./transport";

const submissionSchema = z
  .union([
    z.object({ type: z.literal("input"), status: z.literal("queued") }),
    z.object({
      type: z.literal("input"),
      status: z.literal("placed"),
      entry: z.number().int().positive().safe(),
    }),
    z.object({
      type: z.literal("input"),
      status: z.literal("done"),
      entry: z.number().int().positive().safe(),
      answer: z.number().int().positive().safe(),
    }),
    z.object({
      type: z.literal("input"),
      status: z.literal("unanswered"),
      entry: z.number().int().positive().safe().optional(),
      reason: z.string(),
      detail: z.json().optional(),
    }),
    z.object({ type: z.literal("write"), status: z.literal("queued") }),
    z.object({
      type: z.literal("write"),
      status: z.literal("done"),
      entry: z.number().int().positive().safe(),
    }),
    z.object({
      type: z.literal("write"),
      status: z.literal("unanswered"),
      reason: z.string(),
      detail: z.json().optional(),
    }),
  ])
  .and(
    z.object({
      id: z.number().int().positive().safe(),
      conversationId: z.number().int().positive().safe(),
      requestId: z.string().optional(),
    }),
  );

const taskOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), result: z.json() }).passthrough(),
  z
    .object({
      status: z.enum(["failed", "faulted"]),
      error: z.object({ message: z.string(), detail: z.json().optional() }),
      result: z.json().optional(),
    })
    .passthrough(),
  z
    .object({
      status: z.literal("aborted"),
      reason: z.string().optional(),
      result: z.json().optional(),
    })
    .passthrough(),
  z.object({ status: z.literal("orphaned"), reason: z.string() }).passthrough(),
]);
const taskRecordSchema = z
  .object({
    id: z.number().int().positive().safe(),
    conversationId: z.number().int().positive().safe(),
    kind: z.string(),
    version: z.number().int().nonnegative(),
    input: z.json(),
    owner: z.number().int().positive().safe().optional(),
    background: z.boolean(),
    abortRequested: z.boolean(),
    state: z.discriminatedUnion("status", [
      z.object({ status: z.enum(["pending", "running"]), checkpoint: z.json() }).passthrough(),
      z
        .object({
          status: z.literal("waiting"),
          checkpoint: z.json(),
          on: z.array(z.number().int().positive().safe()),
          policy: z.enum(["failFast", "allSettled"]),
        })
        .passthrough(),
      z
        .object({ status: z.literal("sleeping"), checkpoint: z.json(), until: z.number() })
        .passthrough(),
      z
        .object({ status: z.enum(["completing", "terminal"]), outcome: taskOutcomeSchema })
        .passthrough(),
    ]),
    memos: z.record(z.string(), z.json()).optional(),
  })
  .passthrough();

/** The owner's pick for one question of an ask: the choices they tapped and any words of their own. */
export type AskAnswerPick = { choices: string[]; text?: string };

export type QuietThreadRecords = {
  conversations: readonly DurableConversationSummary[];
  frames: readonly ConversationFrame[];
  entries: readonly DurableEntry[];
  tasks?: readonly {
    identity: DurableConversationIdentity;
    tasks: readonly import("@quietlabs/durable-conversation/contracts").DurableTaskRecord[];
  }[];
  inputSubmissions?: readonly {
    identity: DurableConversationIdentity;
    submission: import("@quietlabs/durable-conversation/contracts").DurableSubmission;
  }[];
  histories: readonly { identity: DurableConversationIdentity; entries: readonly DurableEntry[] }[];
};
const UNAVAILABLE = "Conversation is unavailable in this authenticated durable dataset.";
/** How a reader that reads a thread again and again keeps each read small. */
export type ThreadReadOptions = {
  /** Records an earlier read answered: only the history entries added since are fetched. */
  since?: QuietThreadRecords;
  /** False leaves the view's entries out of frames; the histories carry every entry. */
  frameEntries?: boolean;
};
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
export type CreateThreadOptions = {
  title: string;
  tag: string;
  model: { provider: string; modelId: string };
  reasoning?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  workspace?: string;
  /** The thread's own approval choices over the owner's defaults. */
  approval?: { approvalMode?: "smart" | "yolo"; approvalEscalation?: "ask" | "notify" };
};
type WaitOptions = { timeoutMs: number; pollMs?: number; tree?: boolean };
type WaitOutcome = {
  status: "settled" | "waiting-owner" | "timeout";
  records: QuietThreadRecords;
};
export class QuietRequestError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly detail: string,
  ) {
    super(`Quiet answered ${status} at ${path}: ${detail}`);
  }
}
const OWNER_WORKSPACE = "/workspace";
const identitySchema = z.object({ ownerId: z.string().min(1), datasetId: z.string().min(1) });
const conversationIdentitySchema = identitySchema.extend({
  conversationKey: z.string().min(1),
  conversationId: z.number().int().nonnegative().safe(),
});
const summarySchema = conversationIdentitySchema.extend({
  metadata: z.object({
    title: z.string(),
    archived: z.boolean(),
    pinned: z.boolean().optional(),
    titleSource: z.enum(["placeholder", "generated", "user"]).optional(),
    iconRef: z.string().optional(),
  }),
  message_count: z.number().int().nonnegative(),
  started_by: z.literal("owner").optional(),
  /** The schedule or signal run that started this conversation; its home is the thread the run lives in. */
  started_from: z
    .object({
      homeThreadId: z.string().min(1),
      runId: z.string().min(1),
    })
    .optional(),
  preview: z.string().optional(),
  latest_assistant_preview: z.string().optional(),
  last_message_at: z.number().optional(),
});
function taggedTitle(tag: string, title: string) {
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/u.test(tag))
    throw new Error("A tag is 1-40 lowercase letters, digits, dots, dashes or underscores.");
  return `[${tag}] ${title}`;
}
export function threadTag(conversation: Pick<DurableConversationSummary, "metadata">) {
  return /^\[([a-z0-9][a-z0-9._-]{0,39})\] /u.exec(conversation.metadata.title)?.[1];
}
export function sameIdentity(
  left: DurableConversationIdentity,
  right: DurableConversationIdentity,
) {
  return (
    left.ownerId === right.ownerId &&
    left.datasetId === right.datasetId &&
    left.conversationKey === right.conversationKey &&
    left.conversationId === right.conversationId
  );
}
function durablePath(
  path: string,
  identity: DurableConversationIdentity,
  extra: Record<string, string> = {},
) {
  return `${path}?${new URLSearchParams({
    ownerId: identity.ownerId,
    datasetId: identity.datasetId,
    conversationKey: identity.conversationKey,
    conversationId: String(identity.conversationId),
    ...extra,
  })}`;
}

/** Durable inventory, frames, task graph and entries, without legacy thread/run projections. */
/** What a real app attaches to every owner prompt: its time zone and which app sent it. */
export type OwnerDeviceContext = { timeZone: string; client: "web" | "ios" };

export class QuietSessionClient {
  private dataset?: DurableDatasetIdentity;
  constructor(
    private readonly transport: QuietTransport,
    private readonly device?: OwnerDeviceContext,
  ) {}
  close() {
    this.transport.close();
  }
  async request(request: QuietRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const response = await this.transport.send(request, signal).catch((error) => {
      signal?.throwIfAborted();
      throw error;
    });
    signal?.throwIfAborted();
    const text = new TextDecoder().decode(response.body);
    if (response.status < 200 || response.status >= 300)
      throw new QuietRequestError(response.status, request.path, text.slice(0, 500));
    return z.json().parse(JSON.parse(text || "null"));
  }
  get(path: string, signal?: AbortSignal) {
    return this.request({ method: "GET", path }, signal);
  }
  async systemStatus() {
    return z
      .object({ revision: z.string().nullable() })
      .passthrough()
      .parse(await this.get("/v1/system-status"));
  }
  async inventory(signal?: AbortSignal) {
    const value = z
      .object({ identity: identitySchema, conversations: z.array(summarySchema) })
      .parse(await this.get("/v1/durable/conversations", signal));
    if (
      this.dataset &&
      (value.identity.ownerId !== this.dataset.ownerId ||
        value.identity.datasetId !== this.dataset.datasetId)
    )
      throw new Error("The authenticated durable dataset changed.");
    this.dataset ??= value.identity;
    for (const conversation of value.conversations)
      if (
        conversation.ownerId !== value.identity.ownerId ||
        conversation.datasetId !== value.identity.datasetId
      )
        throw new Error("Durable inventory contains another owner dataset.");
    // SAFETY: The authenticated inventory schema validates numeric IDs and owner/dataset binding.
    return value as {
      identity: DurableDatasetIdentity;
      conversations: DurableConversationSummary[];
    };
  }
  async catalog(signal?: AbortSignal) {
    return (await this.inventory(signal)).conversations;
  }
  /**
   * A conversation and every thread its work started for the owner, however deep: the conversations
   * of the root's key, then those of each key a thread of the set was started from, until no more
   * appear. The root's conversations come first, then each wave of threads in the order found.
   */
  async conversationSet(root: DurableConversationIdentity, signal?: AbortSignal) {
    const { conversations } = await this.inventory(signal);
    if (!conversations.some((item) => sameIdentity(item, root))) throw new Error(UNAVAILABLE);
    const keys = new Set([root.conversationKey]);
    const members: DurableConversationSummary[] = [];
    for (let wave = [root.conversationKey]; wave.length > 0;) {
      const next: string[] = [];
      for (const key of wave) {
        members.push(...conversations.filter((item) => item.conversationKey === key));
        for (const thread of conversations)
          if (thread.started_from?.homeThreadId === key && !keys.has(thread.conversationKey)) {
            keys.add(thread.conversationKey);
            next.push(thread.conversationKey);
          }
      }
      wave = next;
    }
    return members;
  }
  async threadsTagged(tag: string) {
    return (await this.catalog()).filter((item) => threadTag(item) === tag);
  }
  private async admit(identity: DurableConversationIdentity, signal?: AbortSignal) {
    if (!(await this.catalog(signal)).some((item) => sameIdentity(item, identity)))
      throw new Error(UNAVAILABLE);
  }
  async command(command: DurableConversationCommand) {
    const inventory = await this.inventory();
    if (
      command.ownerId !== inventory.identity.ownerId ||
      command.datasetId !== inventory.identity.datasetId
    )
      throw new Error("Command belongs to a retired owner dataset.");
    if (command.type !== "create") await this.admit(command);
    return this.request({
      method: "POST",
      path: "/v1/durable/command",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(command)),
    });
  }
  async createThread(options: CreateThreadOptions) {
    return (await this.create(options)).identity;
  }
  /**
   * Creates a thread with its first message, `content`, in one request, as the apps start a chat;
   * answers its identity and the message's submission.
   */
  async startThread(
    options: CreateThreadOptions,
    content: string,
    attachments: readonly DurableAttachmentReference[] = [],
  ) {
    const { identity, receipt } = await this.create(options, {
      requestId: crypto.randomUUID(),
      content,
      attachments,
      ...this.device,
    });
    const { submissionId } = z
      .object({ input: z.object({ submissionId: z.number().int().positive().safe() }) })
      .parse(receipt).input;
    return { identity, submissionId };
  }
  private async create(options: CreateThreadOptions, input?: DurableFirstInput) {
    const identity = {
      ...(await this.inventory()).identity,
      conversationKey: crypto.randomUUID(),
      conversationId: ROOT_CONVERSATION_ID,
    };
    const receipt = await this.command({
      ...conversationIdentity(identity),
      type: "create",
      requestId: crypto.randomUUID(),
      title: taggedTitle(options.tag, options.title),
      workspace: options.workspace ?? OWNER_WORKSPACE,
      agent: { model: options.model, thinkingLevel: options.reasoning },
      approval: options.approval,
      input,
    });
    return { identity, receipt };
  }
  async prompt(
    identity: DurableConversationIdentity,
    content: string,
    attachments: readonly DurableAttachmentReference[] = [],
  ) {
    return z.object({ submissionId: z.number().int().positive().safe() }).parse(
      await this.command({
        ...conversationIdentity(identity),
        type: "input",
        requestId: crypto.randomUUID(),
        whenBusy: "followUp",
        content,
        attachments,
        ...this.device,
      }),
    ).submissionId;
  }
  async uploadAttachment(
    name: string,
    mediaType: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<DurableAttachmentReference> {
    const attachmentId = crypto.randomUUID();
    const captured = new Uint8Array(bytes);
    try {
      const receipt = z.object({ value: z.object({ attachmentId: z.string() }) }).parse(
        await this.request({
          method: "PUT",
          path: `/v1/attachments/${attachmentId}`,
          headers: {
            "content-type": mediaType,
            "idempotency-key": crypto.randomUUID(),
            "x-quiet-file-name": name,
          },
          body: captured,
        }),
      );
      if (receipt.value.attachmentId !== attachmentId)
        throw new Error("Upload receipt belongs to another attachment.");
    } catch (error) {
      try {
        await this.request({ method: "DELETE", path: `/v1/attachments/${attachmentId}` });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Attachment upload and cleanup failed");
      }
      throw error;
    }
    return {
      attachmentId,
      name,
      mediaType,
      byteLength: captured.byteLength,
      sha256: createHash("sha256").update(captured).digest("hex"),
    };
  }
  async respond(
    identity: DurableConversationIdentity,
    approvalId: string,
    decision: "approved" | "denied",
  ) {
    const frame = await this.detail(identity);
    const card = conversationCards(frame).find((item) => item.id === approvalId);
    if (!card?.policy) throw new Error("Durable approval is no longer available.");
    return this.command({
      ...conversationIdentity(identity),
      type: "response",
      requestId: crypto.randomUUID(),
      waitId: String(card.taskId),
      response: { kind: "approval", approvalId, actionDigest: card.policy.actionDigest, decision },
    });
  }
  async steer(identity: DurableConversationIdentity, content: string) {
    return this.command({
      ...conversationIdentity(identity),
      type: "input",
      requestId: crypto.randomUUID(),
      whenBusy: "steer",
      content,
    });
  }
  /**
   * Answers an ask the way the owner's client does: an ordinary owner message that names the ask,
   * with the picks behind its words when they came from a tap or the sheet. Typed words carry no
   * picks. The ask must be open in this conversation; Quiet reads the answer as a steer or a turn.
   */
  async answerAsk(
    identity: DurableConversationIdentity,
    input: { ask: string; content: string; answers?: readonly AskAnswerPick[] },
  ) {
    return this.command({
      ...conversationIdentity(identity),
      type: "input",
      requestId: crypto.randomUUID(),
      whenBusy: "steer",
      content: input.content,
      answering: input.answers
        ? { ask: input.ask, answers: [...input.answers] }
        : { ask: input.ask },
    });
  }
  async cancelRun(identity: DurableConversationIdentity) {
    return this.command({
      ...conversationIdentity(identity),
      type: "abort",
      requestId: crypto.randomUUID(),
      background: true,
    });
  }
  async stopTask(identity: DurableConversationIdentity, taskId: number) {
    return this.command({
      ...conversationIdentity(identity),
      type: "stopTask",
      requestId: crypto.randomUUID(),
      taskId,
    });
  }
  async archiveThread(identity: DurableConversationIdentity) {
    return this.command({
      ...conversationIdentity(identity),
      type: "metadata",
      requestId: crypto.randomUUID(),
      patch: { archived: true },
    });
  }
  async deleteThread(identity: DurableConversationIdentity) {
    await this.admit(identity);
    return this.request({
      method: "POST",
      path: "/v1/durable/forget",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(conversationIdentity(identity))),
    });
  }
  private async durableRecord(
    identity: DurableConversationIdentity,
    kind: "task" | "submission",
    id: number,
    signal?: AbortSignal,
  ) {
    await this.admit(identity, signal);
    const value = await this.get(
      durablePath(`/v1/durable/${kind}`, identity, { id: String(id) }),
      signal,
    );
    if (value !== null) (kind === "submission" ? submissionSchema : taskRecordSchema).parse(value);
    if (value !== null) {
      const record = z
        .object({
          id: z.number().int().positive().safe(),
          conversationId: z.number().int().nonnegative().safe(),
        })
        .parse(value);
      if (record.id !== id || record.conversationId !== identity.conversationId)
        throw new Error("Durable record belongs to another task or conversation.");
    }
    await this.admit(identity, signal);
    return value;
  }
  async task(identity: DurableConversationIdentity, id: number, signal?: AbortSignal) {
    // SAFETY: durableRecord validates the requested task ID and authenticated conversation binding.
    return (await this.durableRecord(identity, "task", id, signal)) as
      | import("@quietlabs/durable-conversation/contracts").DurableTaskRecord
      | null;
  }
  async submission(identity: DurableConversationIdentity, id: number, signal?: AbortSignal) {
    // SAFETY: durableRecord validates the requested submission ID and authenticated conversation binding.
    return (await this.durableRecord(identity, "submission", id, signal)) as
      | import("@quietlabs/durable-conversation/contracts").DurableSubmission
      | null;
  }
  async tasks(identity: DurableConversationIdentity, signal?: AbortSignal) {
    await this.admit(identity, signal);
    const records = await this.taskRecords(identity, signal);
    await this.admit(identity, signal);
    return records;
  }
  private async taskRecords(identity: DurableConversationIdentity, signal?: AbortSignal) {
    const value = await this.get(durablePath("/v1/durable/tasks", identity), signal);
    const records = z.array(taskRecordSchema).parse(value);
    if (records.some((record) => record.conversationId !== identity.conversationId))
      throw new Error("Durable inventory belongs to another conversation.");
    // SAFETY: The authenticated inventory validates complete durable task records and their conversation binding.
    return records as import("@quietlabs/durable-conversation/contracts").DurableTaskRecord[];
  }
  async submissions(identity: DurableConversationIdentity, signal?: AbortSignal) {
    await this.admit(identity, signal);
    const value = await this.get(durablePath("/v1/durable/submissions", identity), signal);
    const parsed = z.array(submissionSchema).parse(value);
    if (parsed.some((record) => record.conversationId !== identity.conversationId))
      throw new Error("Durable submission inventory belongs to another conversation.");
    // SAFETY: the complete SDK submission lifecycle and numeric identities are validated above.
    const records =
      parsed as import("@quietlabs/durable-conversation/contracts").DurableSubmission[];
    await this.admit(identity, signal);
    return records;
  }
  async startBackground(
    identity: DurableConversationIdentity,
    request: { title: string; prompt: string; model?: string },
  ) {
    await this.admit(identity);
    const value = z
      .object({
        identity: conversationIdentitySchema,
        taskId: z.number().int().positive().safe(),
      })
      .parse(
        await this.request({
          method: "POST",
          path: "/v1/durable/background",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode(
            JSON.stringify({
              identity: conversationIdentity(identity),
              requestId: crypto.randomUUID(),
              ...request,
            }),
          ),
        }),
      );
    if (
      value.identity.ownerId !== identity.ownerId ||
      value.identity.datasetId !== identity.datasetId ||
      value.identity.conversationKey !== identity.conversationKey ||
      value.identity.conversationId === identity.conversationId
    )
      throw new Error("Background receipt belongs to another owner or namespace.");
    // SAFETY: The receipt schema and namespace checks validate the SDK numeric conversation identity.
    return value as typeof value & { identity: DurableConversationIdentity };
  }
  async fork(identity: DurableConversationIdentity, entryId: number, title?: string) {
    const receipt = z.object({ conversationId: z.number().int().nonnegative().safe() }).parse(
      await this.command({
        ...conversationIdentity(identity),
        type: "fork",
        requestId: crypto.randomUUID(),
        entryId,
        title,
      }),
    );
    // SAFETY: The authenticated fork receipt validates the SDK numeric child identity in this namespace.
    return {
      ...conversationIdentity(identity),
      conversationId: receipt.conversationId,
    } as DurableConversationIdentity;
  }
  async compact(identity: DurableConversationIdentity, instructions?: string) {
    return z.object({ taskId: z.number().int().positive().safe() }).parse(
      await this.command({
        ...conversationIdentity(identity),
        type: "compact",
        requestId: crypto.randomUUID(),
        instructions,
      }),
    );
  }
  async executionInstance() {
    const value = identitySchema
      .extend({ instanceId: z.string().min(1) })
      .parse(await this.get("/v1/durable/instance"));
    const { identity } = await this.inventory();
    if (value.ownerId !== identity.ownerId || value.datasetId !== identity.datasetId)
      throw new Error("Durable execution instance belongs to another owner dataset.");
    return value.instanceId;
  }
  async taskAudit(identity: DurableConversationIdentity, id: number, signal?: AbortSignal) {
    await this.admit(identity, signal);
    const value = z
      .object({
        task: taskRecordSchema,
        approvalDecision: z.record(z.string(), z.json()).nullable(),
        approvalWait: z.json(),
      })
      .nullable()
      .parse(
        await this.get(durablePath("/v1/durable/task-audit", identity, { id: String(id) }), signal),
      );
    await this.admit(identity, signal);
    if (!value) return null;
    if (value.task.id !== id || value.task.conversationId !== identity.conversationId)
      throw new Error("Durable task audit belongs to another conversation or task.");
    return {
      ...value,
      // SAFETY: The complete task lifecycle and exact conversation/task IDs were validated above.
      task: value.task as import("@quietlabs/durable-conversation/contracts").DurableTaskRecord,
    };
  }
  async configureApprovalPolicy(
    identity: DurableConversationIdentity,
    patch: { approvalMode?: "smart" | "yolo" | null; approvalEscalation?: "ask" | "notify" | null },
  ) {
    await this.admit(identity);
    return this.request({
      method: "POST",
      path: "/v1/durable/approval-policy",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(
        JSON.stringify({ identity: conversationIdentity(identity), patch }),
      ),
    });
  }
  /** The conversation's current frame; `withoutEntries` leaves out the view's entries. */
  async detail(
    identity: DurableConversationIdentity,
    signal?: AbortSignal,
    options: { withoutEntries?: boolean } = {},
  ) {
    await this.admit(identity, signal);
    return this.frame(identity, signal, options);
  }
  private async frame(
    identity: DurableConversationIdentity,
    signal?: AbortSignal,
    { withoutEntries = false }: { withoutEntries?: boolean } = {},
  ) {
    const subscriptionId = crypto.randomUUID();
    const frame = wireFrameSchema.parse(
      await this.request(
        {
          method: "GET",
          path: durablePath(
            "/v1/durable/watch",
            identity,
            withoutEntries ? { subscriptionId, entries: "omit" } : { subscriptionId },
          ),
          firstFrame: true,
        },
        signal,
      ),
    );
    if (
      !sameIdentity(frame.identity, identity) ||
      frame.subscriptionId !== subscriptionId ||
      frame.sequence !== 0 ||
      frame.view.conversation.id !== identity.conversationId
    )
      throw new Error("Durable frame belongs to another attachment.");
    return frame;
  }
  /**
   * The conversation's history, oldest first. Given the entries an earlier read of this
   * conversation answered, it fetches only the entries after the newest of them: entries are
   * immutable and each one has a higher ID than every entry before it.
   */
  async messages(
    identity: DurableConversationIdentity,
    signal?: AbortSignal,
    known: readonly DurableEntry[] = [],
  ) {
    await this.admit(identity, signal);
    const entries = await this.history(identity, signal, known);
    await this.admit(identity, signal);
    return entries;
  }
  private async history(
    identity: DurableConversationIdentity,
    signal?: AbortSignal,
    known: readonly DurableEntry[] = [],
  ) {
    const ancestry = new Map<number, number>([[identity.conversationId, Infinity]]);
    let current = identity;
    let cutoff = Infinity;
    while (current.conversationId !== ROOT_CONVERSATION_ID) {
      const parent = (await this.frame(current, signal, { withoutEntries: true })).view.conversation
        .parent;
      if (!parent) break;
      if (ancestry.has(parent.conversationId))
        throw new Error("Durable history ancestry contains a cycle.");
      cutoff = Math.min(cutoff, parent.at);
      ancestry.set(parent.conversationId, cutoff);
      current = { ...conversationIdentity(identity), conversationId: parent.conversationId };
    }
    const entries = new Map(known.map((entry) => [entry.id, entry]));
    const seen = new Set<string>();
    let cursor: DurableHistoryPage["next"];
    const newest = Math.max(0, ...entries.keys());
    do {
      const parameters: Parameters<typeof durablePath>[2] = { limit: "200" };
      if (newest) parameters.minEntryId = String(newest + 1);
      if (cursor) parameters.cursor = JSON.stringify(cursor);
      const page = wireHistorySchema.parse(
        await this.get(durablePath("/v1/durable/history", identity, parameters), signal),
      );
      if (!Array.isArray(page.items)) throw new Error("Invalid durable history page.");
      for (const entry of page.items) {
        const limit = ancestry.get(entry.conversationId);
        if (limit === undefined || entry.id > limit)
          throw new Error("Durable history belongs to another conversation.");
        entries.set(entry.id, entry);
      }
      cursor = page.next;
      if (cursor) {
        const key = JSON.stringify(cursor);
        if (seen.has(key)) throw new Error("Durable history cursor repeated.");
        seen.add(key);
      }
    } while (cursor);
    return [...entries.values()].sort((left, right) => left.id - right.id);
  }
  async read(
    identity: DurableConversationIdentity,
    signal?: AbortSignal,
    options: ThreadReadOptions = {},
  ): Promise<QuietThreadRecords> {
    await this.admit(identity, signal);
    const records = await this.records(identity, signal, options);
    const conversations = (await this.catalog(signal)).filter((item) =>
      sameIdentity(item, identity),
    );
    if (!conversations.length) throw new Error(UNAVAILABLE);
    return { conversations, ...records };
  }
  /** Every conversation of the identity's thread, admitted once before its reads and once after. */
  async tree(
    identity: DurableConversationIdentity,
    signal?: AbortSignal,
    options: ThreadReadOptions = {},
  ): Promise<QuietThreadRecords> {
    const conversations = (await this.catalog(signal)).filter(
      (item) => item.conversationKey === identity.conversationKey,
    );
    if (!conversations.some((item) => sameIdentity(item, identity))) throw new Error(UNAVAILABLE);
    const records = await Promise.all(
      conversations.map((item) => this.records(item, signal, options)),
    );
    const admitted = await this.catalog(signal);
    if (!conversations.every((item) => admitted.some((other) => sameIdentity(other, item))))
      throw new Error(UNAVAILABLE);
    return {
      conversations,
      frames: records.flatMap((item) => item.frames),
      tasks: records.flatMap((item) => item.tasks),
      entries: records.flatMap((item) => item.entries),
      histories: records.flatMap((item) => item.histories),
    };
  }
  /** One conversation's frame, history and tasks, for a caller that admits it around the reads. */
  private async records(
    identity: DurableConversationIdentity,
    signal: AbortSignal | undefined,
    { since, frameEntries = true }: ThreadReadOptions,
  ) {
    const [frame, entries, tasks] = await Promise.all([
      this.frame(identity, signal, { withoutEntries: !frameEntries }),
      this.history(
        identity,
        signal,
        since?.histories.find((item) => sameIdentity(item.identity, identity))?.entries,
      ),
      this.taskRecords(identity, signal),
    ]);
    return {
      frames: [frame],
      tasks: [{ identity, tasks }],
      entries,
      histories: [{ identity, entries }],
    };
  }
  async wait(identity: DurableConversationIdentity, options: WaitOptions): Promise<WaitOutcome> {
    const deadline = Date.now() + options.timeoutMs;
    while (true) {
      const records = options.tree ? await this.tree(identity) : await this.read(identity);
      if (records.frames.some((frame) => conversationCards(frame).length > 0 || waitsOnAsk(frame)))
        return { status: "waiting-owner", records };
      if (!threadTreeBusy(records)) return { status: "settled", records };
      if (Date.now() >= deadline) return { status: "timeout", records };
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 1000));
    }
  }
  async stop(records: QuietThreadRecords) {
    for (const conversation of records.conversations) await this.cancelRun(conversation);
  }
}
/** Whether the conversation's run is blocked in ask_user_wait on a question the owner has not answered. */
function waitsOnAsk(frame: ConversationFrame) {
  // SAFETY: pi.live is the SDK-owned live-state document in the authenticated durable frame.
  const live = frame.view.docs["pi.live"] as Readonly<DurableLiveState> | undefined;
  return runningAskWaits(live).length > 0 && conversationOpenAsks(frame).length > 0;
}

export function threadTreeBusy(records: QuietThreadRecords) {
  return records.frames.some((frame) => {
    // SAFETY: pi.live is the SDK-owned live-state document in the authenticated durable frame.
    const live = frame.view.docs["pi.live"] as Readonly<DurableLiveState> | undefined;
    // SAFETY: pi.inbox is the SDK-owned inbox document in the authenticated durable frame.
    const inbox = frame.view.docs["pi.inbox"] as Readonly<DurableInboxState> | undefined;
    return (
      live?.run !== undefined ||
      Boolean(inbox?.items.length) ||
      Object.values(frame.tasks.tasks).some(
        (task) => task.conversationId === frame.identity.conversationId && !task.background,
      )
    );
  });
}

/** Final committed assistant text produced by an actual durable task. */
export function runReply(
  records: Pick<QuietThreadRecords, "histories">,
  identity: DurableConversationIdentity,
  taskId: number,
) {
  return records.histories
    .filter((history) => sameIdentity(history.identity, identity))
    .flatMap((history) => history.entries)
    .filter((entry) => entry.byTaskId === taskId)
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "assistant")
    .map((message) =>
      message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
    )
    .filter((text) => text.trim())
    .at(-1);
}

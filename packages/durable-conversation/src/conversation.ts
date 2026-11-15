import { createHash } from "node:crypto";
import { type Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import {
  awaitWithContext,
  withAbortSignal,
  BACKGROUND_CONTEXT,
} from "@earendil-works/chord/context";
import { z } from "zod";
import {
  AgentDoc,
  Harness,
  CompactionTask,
  LiveDoc,
  InboxDoc,
  ConversationBusy,
  ROOT_CONVERSATION_ID,
  defineDoc,
  type AgentChange,
  type Conversation,
  type HarnessOptions,
  type HarnessSettings,
  type Submission,
  type SubmissionId,
  type TaskId,
  type Storage,
  type Tx,
  type EntryRecord,
  type EntryId,
  type SubmissionRecord,
  type ConversationId,
  type Cursor,
  UserEntry,
  type CommitPublication,
  type ConversationWatch,
} from "@earendil-works/pi-durable";
import {
  JOURNAL_DOCUMENT_RETENTION_MS,
  JournalStorage,
  journalSession,
  withJournalAppendMutation,
  type JournalPersistence,
} from "./journal";
import { DURABLE_READABLE_VERSIONS, DURABLE_VERSION_BASELINE } from "./versions";
import {
  REWIND_ENTRY,
  rewoundEntryIds,
  type DurableSubmissionInput,
  type DurableRunSelector,
  type DurableArchivedBy,
  type DurableConversationCommand,
  type DurableConversationMetadata,
  type DurableTitleSource,
} from "./contracts";

const CONVERSATION_FORMAT = 2;

/** The entry an owner's stop leaves when messages wait, so the next of them starts. */
const RUN_STOPPED_ENTRY = "quiet.run-stopped";

/** Titles a conversation starts with before anyone names it. */
const PLACEHOLDER_TITLES: ReadonlySet<string> = new Set(["New chat", "New thread"]);

export const ConversationMetadataDoc = defineDoc<{
  title: string;
  archived: boolean;
  archivedBy?: DurableArchivedBy;
  pinned?: boolean;
  titleSource: DurableTitleSource;
  iconRef?: string;
}>({
  checkpointWhen: () => false,
  kind: "quiet.conversation-metadata",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ title: "New chat", archived: false, titleSource: "placeholder" }),
});

/** Product inventory reads Pi Durable metadata without loading executable options or task code. */
export async function inspectConversationMetadata(
  storage: Storage,
  context: Context,
  conversationId: ConversationId = ROOT_CONVERSATION_ID,
): Promise<DurableConversationMetadata> {
  const value = await journalSession(storage).snapshot(
    ConversationMetadataDoc,
    conversationId,
    context,
  );
  return value ?? { title: "New chat", archived: false, titleSource: "placeholder" };
}

export const ConversationAttachmentsDoc = defineDoc<{
  inputs: { requestId: string; references: JsonValue; submissionId: number | null }[];
}>({
  checkpointWhen: () => false,
  kind: "quiet.input-attachments",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ inputs: [] }),
});

const AdmissionDoc = defineDoc<{
  format: number;
  manifest: JsonValue;
  commands: { requestId: string; digest: string; pending?: JsonValue; receipt?: JsonValue }[];
}>({
  checkpointWhen: () => false,
  kind: "quiet.conversation-admission",
  version: 2,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    format: CONVERSATION_FORMAT,
    manifest: copyJson(DURABLE_VERSION_BASELINE),
    commands: [],
  }),
});

/** Authentication metadata, independent of role labels on model-facing input. */
const OwnerCommandIndexDoc = defineDoc<{ inputs: string[]; responses: string[] }>({
  checkpointWhen: () => false,
  kind: "quiet.owner-command-index",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ inputs: [], responses: [] }),
});
/**
 * When the owner sent each input, by request id, recorded at admission. A queued input reaches
 * the transcript only at a later boundary, stamped with that time instead, so this is the only
 * record of when the owner actually wrote it.
 */
const OwnerInputTimesDoc = defineDoc<{ submittedAt: Record<string, number> }>({
  checkpointWhen: () => false,
  kind: "quiet.owner-input-times",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ submittedAt: {} }),
});
/** Verify an admitted owner response using the transaction that consumes its authority. */
export async function authenticatedOwnerResponseIn(
  tx: Tx,
  conversationId: ConversationId,
  requestId: string,
  digest: string,
): Promise<JsonValue | undefined> {
  const index = await tx.doc(OwnerCommandIndexDoc, conversationId);
  if (!index.responses.includes(requestId)) return undefined;
  const admission = await tx.doc(AdmissionDoc, conversationId);
  const command = admission.commands.find((item) => item.requestId === requestId);
  return command?.digest === digest && command.receipt !== undefined
    ? copyJson(command.receipt)
    : undefined;
}

export const ConversationForkDoc = defineDoc<{
  parentConversationId: number | null;
  anchorEntryId: number | null;
  ownerInputs: { conversationId: number; entryId: number; submissionId: number }[];
}>({
  checkpointWhen: () => false,
  kind: "quiet.conversation-fork",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ parentConversationId: null, anchorEntryId: null, ownerInputs: [] }),
});
/** The entries the owner wrote, which no other user-role entry can be mistaken for. */
export async function inspectConversationOwnerInputs(
  storage: Storage,
  conversationId: ConversationId,
  context: Context,
): Promise<ReadonlySet<number>> {
  const session = journalSession(storage);
  const entries = new Set<number>();
  const fork = await session.snapshot(ConversationForkDoc, conversationId, context);
  for (const input of fork?.ownerInputs ?? []) entries.add(input.entryId);
  const index = await session.snapshot(OwnerCommandIndexDoc, conversationId, context);
  for (const requestId of index?.inputs ?? []) {
    const submission = await storage.submissionByRequest(
      conversationId,
      `owner:${requestId}`,
      context,
    );
    if (submission?.entry !== undefined) entries.add(submission.entry);
  }
  return entries;
}

/** Harness options a persistent conversation opens with: its settings are a fixed object. */
export type PersistentHarnessOptions = Omit<HarnessOptions, "settings"> & {
  readonly settings?: HarnessSettings;
};

/**
 * Calls `listener` with each commit the session stores, until the returned function is called. Like
 * any commit observer, `listener` runs synchronously and must not block or call session APIs. A
 * listener that throws is logged and keeps its subscription; Pi would detach it for good.
 */
export function onCommits(
  session: Pick<Harness, "observeCommits">,
  listener: (publication: CommitPublication, context: Context) => void,
): () => void {
  const observation = session.observeCommits({
    advance(publication, context) {
      try {
        listener(publication, context);
      } catch (error) {
        console.error("A commit listener failed.", error);
      }
    },
    end: () => {},
  });
  return () => observation.detach();
}

export class ConversationCommandConflict extends Error {
  constructor(requestId: string) {
    super(`Conversation command ${requestId} was already bound to a different payload.`);
    this.name = "ConversationCommandConflict";
  }
}

function canonical(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonical);
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- copyJson validates the JSON boundary.
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => {
          if (a < b) return -1;
          return a > b ? 1 : 0;
        })
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

/**
 * A root conversation stores the extensions it was created with, and Pi uses a stored list
 * exactly as it is. Opened again, it takes the list its host declares now, so an extension added
 * since reaches conversations that already exist.
 */
async function adoptDeclaredExtensions(
  harness: Harness,
  conversation: Conversation,
  agent: AgentChange,
  context: Context,
) {
  const declared = agent.extensions;
  if (!Array.isArray(declared)) return;
  const stored = (await harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context))?.extensions;
  const names = declared.map((extension) => extension.name);
  if (!Array.isArray(stored) || sameJson(stored, names)) return;
  await conversation.configure({ extensions: declared }, context);
}

function sameJson(left: JsonValue, right: JsonValue) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function isJsonRecord(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- copyJson validates the JSON boundary.
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether this code reads data recorded under `stored`: every entry it records, in every
 * section, has exactly the code's version. The code may only add entries; a changed version or
 * an entry the code does not know means a different or newer Runtime wrote the data.
 */
function readsRecordedVersions(stored: JsonValue, code: JsonValue | undefined): boolean {
  if (code === undefined) return false;
  if (!isJsonRecord(stored)) return !isJsonRecord(code) && sameJson(stored, code);
  return (
    isJsonRecord(code) &&
    Object.entries(stored).every(
      ([key, value]) => Object.hasOwn(code, key) && readsRecordedVersions(value, code[key]),
    )
  );
}

function assertReadableAdmission<Admission extends { format: number; manifest: JsonValue }>(
  admission: Admission | undefined,
): asserts admission is Admission {
  const readable = [DURABLE_VERSION_BASELINE, ...DURABLE_READABLE_VERSIONS].some((code) =>
    readsRecordedVersions(admission?.manifest ?? null, copyJson(code)),
  );
  if (admission?.format !== CONVERSATION_FORMAT || !readable)
    throw new Error("Unsupported persistent conversation format; preserve the dataset.");
}

/**
 * Inspect format without opening a scheduler, reconciling tasks, or changing the journal. The
 * manifest is the one the data records; a writer records the current versions when it opens.
 */
export async function inspectConversationFormat(
  storage: Storage,
  context: Context,
): Promise<{ exists: boolean; format: number; manifest: JsonValue }> {
  const session = journalSession(storage);
  const root = await storage.conversation(ROOT_CONVERSATION_ID, context);
  if (!root)
    return {
      exists: false,
      format: CONVERSATION_FORMAT,
      manifest: copyJson(DURABLE_VERSION_BASELINE),
    };
  const admission = await session.snapshot(AdmissionDoc, ROOT_CONVERSATION_ID, context);
  assertReadableAdmission(admission);
  return { exists: true, format: CONVERSATION_FORMAT, manifest: admission.manifest };
}

function commandDigest(payload: JsonValue) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(payload)))
    .digest("hex");
}

type CommandRefusalReason = "invalid-reference" | "message-unavailable" | "invalid-abort-mode";

/** Only Quiet's checks before any command effect may produce a terminal refusal. */
class CommandRefusal extends Error {
  constructor(readonly reason: CommandRefusalReason) {
    super(reason);
  }
}

function refusalReceipt(requestId: string, refusal: CommandRefusal): JsonValue {
  return { requestId, status: "rejected", reason: refusal.reason };
}

function validateCommandMode(command: PersistentConversationCommand) {
  if (
    command.type === "abort" &&
    command.run &&
    (command.background !== undefined || command.runTaskId !== undefined)
  )
    throw new CommandRefusal("invalid-abort-mode");
}

function validateWaitingReference(command: { submissionId?: number; inputRequestId?: string }) {
  if (
    (command.inputRequestId !== undefined) === (command.submissionId !== undefined) ||
    (command.inputRequestId !== undefined && !command.inputRequestId.trim()) ||
    (command.submissionId !== undefined &&
      (!Number.isSafeInteger(command.submissionId) || command.submissionId < 1))
  )
    throw new CommandRefusal("invalid-reference");
}

function requireOwnerSubmission(
  record: SubmissionRecord | undefined,
  conversationId: ConversationId,
): SubmissionRecord {
  if (
    !record ||
    record.conversationId !== conversationId ||
    record.type !== "input" ||
    !record.requestId?.startsWith("owner:")
  )
    throw new CommandRefusal("message-unavailable");
  return record;
}

/** A create's receipt, with its first message's, which says how the message was taken. */
function createReceipt(requestId: string, input: JsonValue | undefined): JsonValue {
  return input === undefined
    ? { requestId, status: "accepted" }
    : { requestId, status: "accepted", input };
}

/** The input command a create's first message is admitted as, or nothing without one. */
function firstInputCommand(
  create: Extract<PersistentConversationCommand, { type: "create" }>,
): Extract<PersistentConversationCommand, { type: "input" }> | undefined {
  const input = create.input;
  if (!input) return undefined;
  if (!input.requestId.trim() || input.requestId === create.requestId)
    throw new Error("A first message requires a request ID of its own.");
  const command: Extract<PersistentConversationCommand, { type: "input" }> = {
    ...input,
    type: "input",
    whenBusy: "followUp",
  };
  if (create.conversationId !== undefined) command.conversationId = create.conversationId;
  return command;
}

export type PersistentConversationCommand = DurableConversationCommand extends infer Command
  ? Command extends object
    ? Omit<Command, "ownerId" | "datasetId" | "conversationKey" | "conversationId"> & {
        conversationId?: ConversationId;
      }
    : never
  : never;

export interface PersistentConversationCommandHandlers {
  recoverStops?(context: Context): Promise<void>;
  inputBlocked?(): boolean;
  /** Close external admission and durably apply domain cancellation before any abort starts. */
  beforeStop?(
    taskIds: readonly TaskId[],
    requestId: string,
    context: Context,
  ): Promise<void | { handled: readonly TaskId[]; settle(): Promise<void> }>;

  onForkAdmission?(
    tx: Tx,
    parent: ConversationId,
    branch: ConversationId,
    context: Context,
  ): Promise<void>;
  /** Whether product work, such as a helper still running, keeps a conversation from rewinding. */
  rewindBlocked?(tx: Tx, conversationId: ConversationId, context: Context): Promise<boolean>;
  onConfigureAdmission?: (
    tx: Tx,
    command: Extract<PersistentConversationCommand, { type: "configure" }>,
    context: Context,
  ) => Promise<void>;
  onMetadataAdmission?: (
    tx: Tx,
    command: Extract<PersistentConversationCommand, { type: "create" | "metadata" }>,
    digest: string,
    context: Context,
    /** The conversation's metadata before the command changed it. */
    previous: DurableConversationMetadata,
  ) => Promise<void>;
  beforeCommandAdmission?: (
    command: PersistentConversationCommand,
    context: Context,
  ) => Promise<() => void>;
  beforeInputAdmission?: (
    command: Extract<PersistentConversationCommand, { type: "input" }>,
    context: Context,
  ) => Promise<() => void>;
  /**
   * The content an admitted owner input is submitted with, such as its words with the images among
   * its attachments; the command's own content when absent.
   */
  inputContent?: (
    command: Extract<PersistentConversationCommand, { type: "input" }>,
    context: Context,
  ) => Promise<Extract<PersistentConversationCommand, { type: "input" }>["content"]>;
  onInputAdmission?: (
    tx: Tx,
    command: Extract<PersistentConversationCommand, { type: "input" }>,
    digest: string,
    context: Context,
  ) => Promise<void>;
  /**
   * The entry an owner input is written as when it asks the agent nothing, such as the owner's
   * answer to a question Quiet relays for another agent; undefined for an input the agent answers.
   * Such an input starts no run: it is written with its user message, which the agent reads at its
   * next boundary, and it is no authenticated owner input.
   */
  passiveInput?: (
    command: Extract<PersistentConversationCommand, { type: "input" }>,
  ) => { kind: string; data?: JsonValue } | undefined;
  /** An owner message waiting as a follow-up becomes a steer of the run working now, in `tx`. */
  onSteerPromotion?: (
    tx: Tx,
    conversationId: ConversationId,
    requestId: string,
    context: Context,
  ) => Promise<void>;
  response?: (
    tx: Tx,
    command: Extract<PersistentConversationCommand, { type: "response" }>,
    digest: string,
    context: Context,
  ) => Promise<JsonValue>;
}

/**
 * Authenticated owner background commands and the helper each started. Commands admitted before
 * the owner's task moved into the helper also hold the passive owner entry they wrote here.
 */
export const OwnerBackgroundDoc = defineDoc<{
  commands: {
    requestId: string;
    digest: string;
    prompt: string;
    entryId?: number;
    submissionId?: number;
    childConversationId: number;
  }[];
}>({
  checkpointWhen: () => false,
  kind: "quiet.owner-background",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ commands: [] }),
});

/**
 * The task an authenticated owner background command gave this helper: the helper's first input,
 * which its coordinator submits as `inputRequestId`, is the owner's own words.
 */
export const OwnerTaskDoc = defineDoc<{
  task: { requestId: string; prompt: string; inputRequestId: string } | null;
}>({
  checkpointWhen: () => false,
  kind: "quiet.owner-task",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ task: null }),
});

export type AuthenticatedOwnerInput = {
  requestId: string;
  /** When the owner sent it, for inputs admitted since that was recorded. */
  submittedAt?: number;
  submission: SubmissionRecord & { readonly entry: NonNullable<SubmissionRecord["entry"]> };
  entry: EntryRecord;
};
const inputReceiptSchema = z.object({ submissionId: z.number().int().positive().safe() });
const pendingInputSchema = z.object({ type: z.literal("input") });

/** How a rewind ended, with the owner's message it took out when it started at one. */
type RewindReceipt =
  | { requestId: string; status: "rejected"; reason: "busy" | "nothing-to-rewind" }
  | { requestId: string; status: "rewound"; removedCount: number }
  | {
      requestId: string;
      status: "rewound";
      removedCount: number;
      input: { text: string; attachments: JsonValue };
    };

/** One entry a branch carries over, by the id it had in the conversation it came from. */
export type BranchSeedEntry = {
  id: number;
  kind: string;
  model?: EntryRecord["model"];
  data?: JsonValue;
  head?: number;
  edits?: EntryRecord["edits"];
  /** Present when the entry is a message the owner sent, with the files it carried. */
  owner?: { attachments: JsonValue[] };
};
export type BranchSeed = { requestId: string; title: string; entries: BranchSeedEntry[] };

/** One persistent Pi Durable root per product conversation; no run history enters this API. */
export class PersistentConversation {
  private line: Promise<unknown> = Promise.resolve();
  private closed = false;
  private activation?: Promise<void>;
  private inputDrainReady = false;
  private draining?: Promise<void>;
  private drainRequested = false;

  private constructor(
    private readonly storage: Storage,
    private readonly durableHarness: Harness,
    private readonly durableConversation: Conversation,
    private readonly commandHandlers: PersistentConversationCommandHandlers,
  ) {}

  get conversation(): Pick<
    Conversation,
    | "id"
    | "agent"
    | "configure"
    | "compact"
    | "commit"
    | "context"
    | "entries"
    | "abort"
    | "waitForIdle"
    | "watch"
  > {
    return this.durableConversation;
  }

  get harness(): Pick<
    Harness,
    | "inspect"
    | "getTask"
    | "watchTaskGraph"
    | "watchDoc"
    | "snapshot"
    | "usage"
    | "waitForTask"
    | "observeCommits"
    | "subscribeClose"
    | "closed"
  > {
    return this.durableHarness;
  }

  /**
   * The replayed journal this conversation runs on, current through its latest commit, for a
   * reader that would otherwise replay the same journal into a second copy. Read it only.
   */
  get replayed(): Storage {
    return this.storage;
  }

  static async open(
    persistence: JournalPersistence,
    options: PersistentHarnessOptions,
    initialAgent: AgentChange,
    context: Context,
    mode: "execute" | "observe" = "execute",
    onOpen?: (conversation: PersistentConversation) => void,
    commandHandlers: PersistentConversationCommandHandlers = {},
  ): Promise<PersistentConversation> {
    const storage = await JournalStorage.open(persistence, context);
    let harness: Harness | undefined;
    try {
      // Inspect before opening executable definitions or resuming any stored task.
      const format = await inspectConversationFormat(storage, context);
      const root = format.exists;
      const inputBlocked = async (tx: Tx, id: ConversationId) => {
        const metadata = await tx.doc(ConversationMetadataDoc, id);
        const inbox = await tx.doc(InboxDoc, id);
        return (
          (metadata.archived && inbox.items.some((item) => item.mode !== "write")) ||
          Boolean(commandHandlers.inputBlocked?.()) ||
          Boolean(await options.settings?.inputBlocked?.(tx, id))
        );
      };
      harness = await Harness.open(
        storage,
        {
          ...options,
          settings: {
            // Input queued behind a failed run starts the next run, as it does after an answer.
            afterFailedRun: "continue",
            ...options.settings,
            documentRetentionMs: JOURNAL_DOCUMENT_RETENTION_MS,
            inputBlocked,
          },
          async conversationCreated(tx, record) {
            await tx.doc(AdmissionDoc, record.id);
            await tx.doc(OwnerCommandIndexDoc, record.id);
            await options.conversationCreated?.(tx, record);
          },
        },
        context,
      );
      if (mode === "observe" && !root) throw new Error("Conversation does not exist.");
      const conversation = root
        ? (await harness.conversation(ROOT_CONVERSATION_ID, context))!
        : await harness.root(context, {
            agent: initialAgent,
            init: async (tx, id) => {
              await tx.doc(AdmissionDoc, id);
              await tx.doc(OwnerCommandIndexDoc, id);
            },
          });
      if (root && mode === "execute")
        await adoptDeclaredExtensions(harness, conversation, initialAgent, context);
      const result = new PersistentConversation(storage, harness, conversation, commandHandlers);
      onOpen?.(result);
      if (mode === "execute") await result.activate(context);
      return result;
    } catch (error) {
      if (harness) await harness.close(BACKGROUND_CONTEXT);
      else await storage.close(BACKGROUND_CONTEXT);
      throw error;
    }
  }

  activate(context: Context): Promise<void> {
    if (this.closed) return Promise.reject(new Error("The persistent conversation is closed."));
    if (!this.activation) {
      const activation = this.recordCurrentVersions(context)
        .then(() => this.commandHandlers.recoverStops?.(context))
        .then(() => this.recoverAdmissions(context))
        .then(() => {
          this.durableHarness.resume();
          this.inputDrainReady = true;
        })
        .then(() => this.drainInputs(context));
      this.activation = activation;
      void activation.catch(() => {
        if (this.activation === activation) {
          this.activation = undefined;
          this.inputDrainReady = false;
        }
      });
    }
    return this.activation;
  }

  /** Recheck the existing inbox at a normal final boundary, without waiting for a resource. */
  drainInputs(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.closed || !this.inputDrainReady) return Promise.resolve();
    this.drainRequested = true;
    this.draining ??= this.drainInbox(context).finally(() => {
      this.draining = undefined;
      if (this.drainRequested && !this.closed)
        void this.drainInputs().catch((error) =>
          console.error("Resource inbox drain failed.", error),
        );
    });
    return this.draining;
  }

  private async drainInbox(context: Context) {
    while (this.drainRequested && !this.closed) {
      this.drainRequested = false;
      if (this.commandHandlers.inputBlocked?.()) return;
      for (const record of await this.conversationRecords(context)) {
        if (
          (await this.durableHarness.snapshot(ConversationMetadataDoc, record.id, context))
            ?.archived
        )
          continue;
        const target = await this.durableHarness.conversation(record.id, context);
        if (target)
          await this.startWaitingAfterStop(target, `resource:${crypto.randomUUID()}`, context);
      }
    }
  }

  /** A watch of one conversation's view: its newest entries and live run state. */
  async watchConversation(
    conversationId: ConversationId,
    context: Context,
  ): Promise<ConversationWatch> {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    const conversation = await this.durableHarness.conversation(conversationId, context);
    if (!conversation) throw new Error(`Conversation ${conversationId} does not exist.`);
    return conversation.watch(context);
  }

  async submit(input: DurableSubmissionInput, context: Context): Promise<Submission> {
    const receipt = await this.command(
      { type: "input", requestId: input.requestId, content: input.content, whenBusy: "followUp" },
      context,
    );
    // SAFETY: input commands produce Pi Durable submission identities through executeCommand.
    const id = (receipt as { submissionId: Submission["id"] }).submissionId;
    const submission = await this.durableHarness.submission(id, context);
    if (!submission) throw new Error("The admitted submission is missing.");
    return submission;
  }

  command(
    command: PersistentConversationCommand,
    context: Context,
    submittedAt = Date.now(),
  ): Promise<JsonValue> {
    if (this.closed) return Promise.reject(new Error("The persistent conversation is closed."));
    const captured = structuredClone(command);
    const targetId = captured.conversationId ?? this.conversation.id;
    const operation = this.line.then(async () => {
      await this.activate(context);
      await this.recoverAdmissions(context);
      const target = await this.durableHarness.conversation(targetId, context);
      if (!target) throw new Error("Command conversation is unavailable.");
      if (captured.type === "create" && targetId !== this.conversation.id)
        throw new Error("Child conversations are created only through owned tasks.");
      if (!captured.requestId.trim())
        throw new Error("A conversation command requires a request ID.");
      if (
        ![
          "input",
          "create",
          "metadata",
          "fork",
          "rewind",
          "compact",
          "response",
          "configure",
          "abort",
          "withdraw",
          "edit",
          "steer",
          "stopTask",
        ].includes(captured.type)
      )
        throw new Error("Unsupported persistent conversation command; preserve the dataset.");
      const payload = copyJson(captured, { omitUndefinedProperties: true });
      const digest = commandDigest(payload);
      // A new conversation's first message is admitted as the input it is, in the create's commit.
      const firstInput = captured.type === "create" ? firstInputCommand(captured) : undefined;
      let bindCustody: (() => void) | undefined;
      let firstInputAdmitted = false;
      const bindAdmission = await this.commandHandlers.beforeCommandAdmission?.(captured, context);
      const bindFirstInput =
        firstInput && (await this.commandHandlers.beforeCommandAdmission?.(firstInput, context));
      const admissionContext = withJournalAppendMutation(context, () => {
        bindAdmission?.();
        bindFirstInput?.();
        bindCustody?.();
      });
      const owners =
        captured.type === "fork" || captured.type === "rewind"
          ? await this.ownerInputs(context, targetId)
          : [];
      const receipt = await target.commit(async (tx) => {
        const admission = await tx.doc(AdmissionDoc, targetId);
        const ownerCommands = await tx.doc(OwnerCommandIndexDoc, targetId);
        const existing = admission.commands.find((item) => item.requestId === captured.requestId);
        if (existing && existing.digest !== digest)
          throw new ConversationCommandConflict(captured.requestId);
        if (existing?.receipt !== undefined) {
          if (!firstInput) return copyJson(existing.receipt);
          const input = admission.commands.find(
            (item) => item.requestId === firstInput.requestId,
          )?.receipt;
          return createReceipt(
            captured.requestId,
            input === undefined ? undefined : copyJson(input),
          );
        }
        if (!existing) {
          try {
            validateCommandMode(captured);
            if (
              captured.type === "withdraw" ||
              captured.type === "edit" ||
              captured.type === "steer"
            ) {
              validateWaitingReference(captured);
              let record;
              if (captured.inputRequestId !== undefined)
                record = await tx.submissionByRequest(targetId, `owner:${captured.inputRequestId}`);
              else {
                // SAFETY: validateWaitingReference checked the positive numeric submission ID.
                const stored = requireOwnerSubmission(
                  await this.storage.submission(captured.submissionId as SubmissionId, context),
                  targetId,
                );
                record = await tx.submissionByRequest(targetId, stored.requestId!);
                if (record?.id !== stored.id) throw new CommandRefusal("message-unavailable");
              }
              requireOwnerSubmission(record, targetId);
            }
          } catch (error) {
            if (!(error instanceof CommandRefusal)) throw error;
            const rejected = refusalReceipt(captured.requestId, error);
            admission.commands.push({ requestId: captured.requestId, digest, receipt: rejected });
            return rejected;
          }
        }
        if (captured.type === "fork") {
          if (!Number.isSafeInteger(captured.entryId) || captured.entryId < 1)
            throw new Error("Fork entry ID is invalid.");
          // SAFETY: the positive ID is checked against fork-aware history before creating the branch.
          const entryId = captured.entryId as EntryId;
          const entry = await this.storage.scanEntries(
            { conversationId: targetId, minEntryId: entryId, maxEntryId: entryId },
            1,
            undefined,
            context,
          );
          if (!entry.items.some((item) => item.id === entryId))
            throw new Error("Fork entry belongs to another conversation.");
          if (
            captured.title !== undefined &&
            (!captured.title.trim() || captured.title.length > 200)
          )
            throw new Error("A conversation title must contain 1 to 200 characters.");
          const branch = await tx.forkConversation(targetId, entryId, {
            ownership: { kind: "ownerless" },
          });
          const provenance = await tx.doc(ConversationForkDoc, branch.id);
          provenance.parentConversationId = targetId;
          provenance.anchorEntryId = entryId;
          provenance.ownerInputs = owners
            .filter((owner) => owner.entry.id <= entryId)
            .map((owner) => ({
              conversationId: owner.entry.conversationId,
              entryId: owner.entry.id,
              submissionId: owner.submission.id,
            }));
          await this.commandHandlers.onForkAdmission?.(tx, targetId, branch.id, context);
          const metadata = await tx.doc(ConversationMetadataDoc, branch.id);
          const source = await tx.doc(ConversationMetadataDoc, targetId);
          metadata.title = captured.title ?? source.title;
          metadata.titleSource = captured.title === undefined ? source.titleSource : "generated";
          const accepted = {
            requestId: captured.requestId,
            status: "accepted",
            conversationId: branch.id,
          };
          admission.commands.push({ requestId: captured.requestId, digest, receipt: accepted });
          return accepted;
        }
        if (captured.type === "rewind") {
          const accepted = await this.rewind(tx, targetId, captured, owners, context);
          admission.commands.push({ requestId: captured.requestId, digest, receipt: accepted });
          return accepted;
        }
        if (captured.type === "create" || captured.type === "metadata") {
          if (captured.type === "create" && admission.commands.length)
            throw new Error("The durable conversation already exists.");
          const patch = captured.type === "create" ? { title: captured.title } : captured.patch;
          if (patch.title !== undefined && (!patch.title.trim() || patch.title.length > 200))
            throw new Error("A conversation title must contain 1 to 200 characters.");
          const metadata = await tx.doc(ConversationMetadataDoc, targetId);
          const previous: DurableConversationMetadata = { ...metadata };
          if (captured.type === "create")
            metadata.titleSource = PLACEHOLDER_TITLES.has(captured.title)
              ? "placeholder"
              : "generated";
          if (patch.title !== undefined) metadata.title = patch.title;
          // A rename is the owner's choice, which Quiet never names over.
          if (captured.type === "metadata" && patch.title !== undefined)
            metadata.titleSource = "user";
          if ("archived" in patch && patch.archived !== undefined) {
            metadata.archived = patch.archived;
            metadata.archivedBy = patch.archived ? (patch.archivedBy ?? "owner") : undefined;
          }
          if ("pinned" in patch && patch.pinned !== undefined) metadata.pinned = patch.pinned;
          await this.commandHandlers.onMetadataAdmission?.(
            tx,
            captured,
            digest,
            admissionContext,
            previous,
          );
          const accepted = createReceipt(captured.requestId, undefined);
          admission.commands.push({ requestId: captured.requestId, digest, receipt: accepted });
          if (firstInput) {
            const inputPayload = copyJson(firstInput, { omitUndefinedProperties: true });
            const inputDigest = commandDigest(inputPayload);
            bindCustody = await this.admitInput(tx, targetId, firstInput, inputDigest, {
              owners: ownerCommands,
              context,
              submittedAt,
            });
            firstInputAdmitted = true;
            admission.commands.push({
              requestId: firstInput.requestId,
              digest: inputDigest,
              pending: inputPayload,
            });
          }
          return accepted;
        }
        if (captured.type === "compact") {
          const input: import("@earendil-works/pi-durable").CompactionInput = { reason: "manual" };
          if (captured.instructions !== undefined) input.instructions = captured.instructions;
          const taskId = await tx.createTask(CompactionTask, input, {
            ownership: { kind: "conversation" },
            conversationId: targetId,
            background: false,
          });
          const live = await tx.doc(LiveDoc, targetId);
          (live.compactions ??= []).push({
            taskId,
            trigger: "manual",
            blocking: false,
            attempt: 1,
          });
          const accepted = { taskId };
          admission.commands.push({ requestId: captured.requestId, digest, receipt: accepted });
          return accepted;
        }
        if (captured.type === "response") {
          if (!this.commandHandlers.response)
            throw new Error("Wait response dispatch is not installed.");
          const accepted = copyJson(
            await this.commandHandlers.response(tx, captured, digest, context),
          );
          admission.commands.push({
            requestId: captured.requestId,
            digest,
            receipt: accepted,
          });
          ownerCommands.responses.push(captured.requestId);
          return accepted;
        }
        if (!existing) {
          if (captured.type === "configure")
            await this.commandHandlers.onConfigureAdmission?.(tx, captured, admissionContext);
          if (captured.type === "stopTask") {
            if (!Number.isSafeInteger(captured.taskId) || captured.taskId < 1)
              throw new Error("Task ID is invalid.");
            // SAFETY: validate the numeric reference against its actual record before admission.
            const task = await tx.task(captured.taskId as TaskId);
            if (!task || task.conversationId !== targetId)
              throw new Error("Task belongs to another conversation.");
          }
          if (captured.type === "input")
            bindCustody = await this.admitInput(tx, targetId, captured, digest, {
              owners: ownerCommands,
              context,
              submittedAt,
            });
          admission.commands.push({
            requestId: captured.requestId,
            digest,
            pending: payload,
          });
        }
        return undefined;
      }, admissionContext);
      if (receipt !== undefined) {
        if (!firstInput || !firstInputAdmitted) return receipt;
        // The create was just admitted, and its first message waits to be submitted.
        const input = await this.executeAndComplete(targetId, firstInput, context);
        return createReceipt(captured.requestId, input);
      }
      const executionContext =
        captured.type === "abort" && captured.run
          ? withJournalAppendMutation(context, () => bindAdmission?.())
          : context;
      const result = await this.executeAndComplete(targetId, captured, executionContext);
      return result;
    });
    this.line = operation.catch(() => {});
    return operation;
  }

  /**
   * Records owner input `command` as admitted in `tx`: the owner's own words, and the files it
   * carries, whose custody the returned bind takes in the same append.
   */
  private async admitInput(
    tx: Tx,
    targetId: ConversationId,
    command: Extract<PersistentConversationCommand, { type: "input" }>,
    digest: string,
    {
      owners,
      context,
      submittedAt,
    }: {
      owners: { inputs: string[] };
      context: Context;
      submittedAt: number;
    },
  ) {
    await this.commandHandlers.onInputAdmission?.(tx, command, digest, context);
    owners.inputs.push(command.requestId);
    (await tx.doc(OwnerInputTimesDoc, targetId)).submittedAt[command.requestId] = submittedAt;
    if (command.attachments?.length && !this.commandHandlers.beforeInputAdmission)
      throw new Error("Attachment custody is not installed.");
    const bind = await this.commandHandlers.beforeInputAdmission?.(command, context);
    if (command.attachments?.length) {
      const attachments = await tx.doc(ConversationAttachmentsDoc, targetId);
      attachments.inputs.push({
        requestId: command.requestId,
        references: copyJson(command.attachments),
        submissionId: null,
      });
    }
    return bind;
  }

  private async executeCommand(
    command: PersistentConversationCommand,
    context: Context,
  ): Promise<JsonValue> {
    const target = await this.durableHarness.conversation(
      command.conversationId ?? this.conversation.id,
      context,
    );
    if (!target) throw new Error("Command conversation is unavailable.");
    validateCommandMode(command);
    if (command.type === "input") {
      const content =
        (await this.commandHandlers.inputContent?.(command, context)) ?? command.content;
      const passive = this.commandHandlers.passiveInput?.(command);
      if (passive) {
        const message = { role: "user" as const, content, timestamp: Date.now() };
        const submission = await target.submit(
          {
            type: "write",
            requestId: `owner:${command.requestId}`,
            entry: { ...passive, model: [message] },
          },
          context,
        );
        return { submissionId: submission.id };
      }
      try {
        const submission = await target.submit(
          { ...command, content, requestId: `owner:${command.requestId}` },
          context,
        );
        return { submissionId: submission.id };
      } catch (error) {
        if (error instanceof ConversationBusy) return { status: "rejected", reason: "busy" };
        throw error;
      }
    }
    if (command.type === "abort" && command.run) {
      return this.stopSelectedRun(target, command.requestId, command.run, context);
    }
    if (command.type === "configure") await target.configure(command.agent, context);
    else if (command.type === "abort" && command.background) {
      const tasks = (await this.durableHarness.inspect(context)).tasks
        .filter(
          ({ record }) =>
            record.conversationId === target.id &&
            record.owner === undefined &&
            record.state.status !== "terminal",
        )
        .map(({ record }) => record.id);
      await this.stopTasks(target, tasks, command.requestId);
    } else if (command.type === "abort")
      await this.stopRun(target, command.requestId, command.runTaskId, context);
    else if (command.type === "withdraw") {
      const record = await this.waitingSubmission(target, command, context);
      const result = await this.durableHarness.abortSubmission(record.id, context, target.id);
      return { requestId: command.requestId, status: result === "aborted" ? "withdrawn" : "taken" };
    } else if (command.type === "edit" || command.type === "steer") {
      const record = await this.waitingSubmission(target, command, context);
      const outcome = await target.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, target.id);
        const item = inbox.items.find((entry) => entry.id === record.id);
        // Once placed, the message is in the transcript and no longer waits to be changed.
        if (!item || item.mode === "write") return "taken";
        if (command.type === "edit") {
          item.content = command.content;
          return "edited";
        }
        if (item.mode === "followUp") {
          item.mode = "steer";
          // SAFETY: the owner's input request ID is the submission's request without its owner prefix.
          await this.commandHandlers.onSteerPromotion?.(
            tx,
            target.id,
            record.requestId!.slice("owner:".length),
            context,
          );
        }
        return "steering";
      }, context);
      return { requestId: command.requestId, status: outcome };
    } else if (command.type === "stopTask") {
      if (!Number.isSafeInteger(command.taskId) || command.taskId < 1)
        throw new Error("Task ID is invalid.");
      // SAFETY: the numeric task ID is matched against its persisted conversation before control.
      const taskId = command.taskId as TaskId;
      const task = await this.durableHarness.getTask(taskId, context);
      if (!task || task.conversationId !== target.id)
        throw new Error("Task belongs to another conversation.");
      await this.stopTasks(target, [taskId], command.requestId);
    } else throw new Error("Unsupported persistent conversation command; preserve the dataset.");
    return { requestId: command.requestId, status: "accepted" };
  }

  /**
   * The owner's own message still waiting in `target`, named by the submission of another device or
   * the request of the one that sent it.
   */
  private async waitingSubmission(
    target: Conversation,
    command: { readonly submissionId?: number; readonly inputRequestId?: string },
    context: Context,
  ): Promise<SubmissionRecord> {
    validateWaitingReference(command);
    let record;
    if (command.inputRequestId !== undefined)
      record = await this.storage.submissionByRequest(
        target.id,
        `owner:${command.inputRequestId}`,
        context,
      );
    else if (Number.isSafeInteger(command.submissionId) && command.submissionId! > 0)
      // SAFETY: the numeric ID is matched against its persisted submission below.
      record = await this.storage.submission(command.submissionId as SubmissionId, context);
    return requireOwnerSubmission(record, target.id);
  }

  /**
   * Takes entries out of what the conversation shows and what its model sees, with one entry
   * that omits them from the context; the journal keeps them, and no work they did runs again.
   * Only an idle conversation rewinds, so no answer or effect is in flight for what it removes.
   */
  private async rewind(
    tx: Tx,
    conversationId: ConversationId,
    { requestId, entryId }: Extract<PersistentConversationCommand, { type: "rewind" }>,
    owners: readonly AuthenticatedOwnerInput[],
    context: Context,
  ): Promise<RewindReceipt> {
    const live = await tx.doc(LiveDoc, conversationId);
    const inbox = await tx.doc(InboxDoc, conversationId);
    let busy =
      live.run !== undefined || Boolean(live.compactions?.length) || inbox.items.length > 0;
    let cursor: Cursor | undefined;
    while (!busy) {
      const page = await tx.scanTasks({ conversationId }, 200, cursor);
      busy = page.items.some((task) => !task.background && task.state.status !== "terminal");
      cursor = page.next;
      if (!cursor) break;
    }
    if (!busy)
      busy = (await this.commandHandlers.rewindBlocked?.(tx, conversationId, context)) ?? false;
    if (busy) return { requestId, status: "rejected", reason: "busy" };
    const entries: EntryRecord[] = [];
    cursor = undefined;
    do {
      const page = await tx.scanEntries({ conversationId }, 200, cursor);
      entries.push(...page.items);
      cursor = page.next;
    } while (cursor);
    const removed = rewoundEntryIds(entries);
    const shown = entries.filter((entry) => !removed.has(entry.id));
    const owner =
      entryId === undefined
        ? owners.findLast((input) => shown.some((entry) => entry.id === input.entry.id))
        : owners.find((input) => input.entry.id === entryId);
    const cut = entryId ?? owner?.entry.id;
    if (cut === undefined) return { requestId, status: "rejected", reason: "nothing-to-rewind" };
    if (!shown.some((entry) => entry.id === cut))
      throw new Error("Rewind entry is not shown in this conversation.");
    const dropped = shown.filter((entry) => entry.id >= cut);
    const edits = dropped
      .filter((entry) => entry.head === undefined && entry.model?.length)
      .map((entry) => ({ target: entry.id, action: "omit" as const }));
    const data = { from: cut, through: dropped[0]!.id };
    // A compaction or reset among them would keep heading the context; this rewind heads it
    // instead, as the context was before them.
    if (dropped.some((entry) => entry.head !== undefined)) {
      // SAFETY: a shown entry ID is positive, so the entry before it is a valid cutoff or none.
      const before = cut > 1 ? ((cut - 1) as EntryId) : undefined;
      const previous = before
        ? await this.storage.findLatestHeadMarker(conversationId, before, context)
        : undefined;
      const head = previous?.head ?? entries.at(-1)!.id;
      await tx.appendEntry(
        conversationId,
        previous?.model
          ? { kind: REWIND_ENTRY, data, edits, head, model: previous.model }
          : { kind: REWIND_ENTRY, data, edits, head },
      );
    } else await tx.appendEntry(conversationId, { kind: REWIND_ENTRY, data, edits });
    const removedCount = dropped.filter(
      (entry) => entry.kind !== "pi.system" && entry.kind !== REWIND_ENTRY,
    ).length;
    if (owner?.entry.id !== cut) return { requestId, status: "rewound", removedCount };
    const message = owner.entry.model?.[0];
    const content = message?.role === "user" ? message.content : "";
    const attachments = await tx.doc(ConversationAttachmentsDoc, owner.entry.conversationId);
    return {
      requestId,
      status: "rewound",
      removedCount,
      input: {
        text: Array.isArray(content)
          ? content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
          : content,
        attachments: copyJson(
          attachments.inputs.find((item) => item.submissionId === owner.submission.id)
            ?.references ?? [],
        ),
      },
    };
  }

  private async stopSelectedRun(
    target: Conversation,
    requestId: string,
    selector: DurableRunSelector,
    context: Context,
  ): Promise<JsonValue> {
    const deadline = AbortSignal.timeout(10_000);
    const rejected = (reason: string) => ({ requestId, status: "rejected", reason });
    let selected: SubmissionRecord | undefined;
    if (selector.kind === "input-request") {
      selected = await this.storage.submissionByRequest(
        target.id,
        `owner:${selector.requestId}`,
        context,
      );
      if (!selected) return rejected("run-not-found");
    } else {
      // SAFETY: the wire validates the numeric ID; storage scopes the exact entry to this conversation.
      const entry = await this.storage.entry(target.id, selector.entryId as EntryId, context);
      if (!entry || entry.entry.conversationId !== target.id) return rejected("run-not-found");
      if (entry.entry.kind !== "pi.user" && entry.entry.kind !== "quiet.todo-opening")
        return rejected("run-not-found");
      const live = await this.durableHarness.snapshot(LiveDoc, target.id, context);
      for (const id of live?.run?.inputs ?? []) {
        const input = await this.storage.submission(id, context);
        if (
          input?.entry === selector.entryId &&
          input.conversationId === target.id &&
          input.type === "input"
        ) {
          selected = input;
          break;
        }
      }
      if (!selected) return rejected("run-not-active");
    }
    const submissionId = selected.id;
    for (;;) {
      if (this.closed) throw new Error("The persistent conversation is closed.");
      const input = await this.storage.submission(submissionId, context);
      if (!input || input.conversationId !== target.id || input.type !== "input")
        throw new Error("Selected run settlement is unavailable.");
      if (input.status === "done") return rejected("run-not-active");
      if (input.status === "unanswered") {
        if (input.reason !== "aborted") return rejected("run-not-active");
        await this.startWaitingAfterStop(target, requestId, context);
        return { requestId, status: "stopped", run: selector, outcome: "aborted" };
      }
      const live = await this.durableHarness.snapshot(LiveDoc, target.id, context);
      if (input.status !== "placed" || !live?.run?.inputs.includes(submissionId)) {
        // Settlement can commit between the record read and the live read. Only a fresh explicit
        // outcome can turn membership loss into success.
        const settled = await this.storage.submission(submissionId, context);
        if (settled?.status === "done" || settled?.status === "unanswered") continue;
        if (input.status === "queued") return rejected("run-not-active");
        throw new Error("Selected run settlement is unavailable.");
      }
      const taskId = live.run.taskId;
      if (!(await this.stopTasks(target, [taskId], requestId, deadline)))
        return { requestId, status: "accepted", run: selector };
      // If handover won before the abort mark, the same input now names its new owner.
    }
  }

  /** Cancellation acceptance never supplies task or external-resource settlement evidence. */
  private async stopTasks(
    target: Conversation,
    taskIds: readonly TaskId[],
    requestId: string,
    deadline?: AbortSignal,
  ) {
    const context = BACKGROUND_CONTEXT;
    const active: TaskId[] = [];
    for (const id of new Set(taskIds)) {
      const task = await this.durableHarness.getTask(id, context);
      if (!task || task.conversationId !== target.id)
        throw new Error("Task belongs to another conversation.");
      // Terminal records remain readable after their task documents have retired.
      if (task.state.status !== "terminal") active.push(id);
    }
    const stopDomain = await this.commandHandlers.beforeStop?.(active, requestId, context);
    const work = Promise.all([
      stopDomain?.settle(),
      ...active.map(async (id) => {
        if (!stopDomain?.handled.includes(id)) await this.durableHarness.abortTask(id, context);
        await this.durableHarness.waitForTask(id, context);
      }),
    ]);
    // Keep observing the real work after the caller's bounded wait. Cleanup uses the writer's
    // lifetime, not the cancelled request's context; no synthetic terminal state is written.
    void work.catch((error) => console.error("Stopped task observation failed.", error));
    const signal = deadline ?? AbortSignal.timeout(10_000);
    try {
      await awaitWithContext(work, withAbortSignal(signal, context));
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  }

  private async startWaitingAfterStop(target: Conversation, requestId: string, context: Context) {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    if ((await this.durableHarness.snapshot(LiveDoc, target.id, context))?.run) return;
    const inbox = await this.durableHarness.snapshot(InboxDoc, target.id, context);
    if (inbox?.items.some((item) => item.mode !== "write"))
      await target.submit(
        {
          type: "write",
          requestId: `owner-stop:${requestId}`,
          entry: { kind: RUN_STOPPED_ENTRY, data: {}, model: [] },
        },
        context,
      );
  }

  /**
   * The owner's stop: ends the conversation's foreground work but, unlike `Conversation.abort()`,
   * keeps the messages waiting for it, and starts the first of them.
   */
  private async stopRun(
    target: Conversation,
    requestId: string,
    runTaskId: number | undefined,
    context: Context,
  ) {
    const activeRunTaskId = (await this.durableHarness.snapshot(LiveDoc, target.id, context))?.run
      ?.taskId;
    if (runTaskId === undefined) {
      const live = (await this.durableHarness.inspect(context)).tasks.filter(
        ({ record }) =>
          record.conversationId === target.id &&
          record.owner === undefined &&
          (!record.background || record.id === activeRunTaskId) &&
          record.state.status !== "terminal",
      );
      if (
        !(await this.stopTasks(
          target,
          live.map(({ record }) => record.id),
          requestId,
        ))
      )
        return;
    } else {
      // A stop meant for one run touches only that run, and leaves a run that replaced it working.
      if (activeRunTaskId === undefined || activeRunTaskId !== runTaskId) return;
      if (!(await this.stopTasks(target, [activeRunTaskId], requestId))) return;
      // Waiting input that started a run meanwhile is that run's, not a stop to mark.
      if ((await this.durableHarness.snapshot(LiveDoc, target.id, context))?.run) return;
    }
    const inbox = await this.durableHarness.snapshot(InboxDoc, target.id, context);
    // An idle conversation places what waits at the next submission; this marks the stop. Its empty
    // `model` adds nothing the model sees, but unlike a display-only write it runs the boundary.
    if (inbox?.items.some((item) => item.mode !== "write"))
      await target.submit(
        {
          type: "write",
          requestId: `owner-stop:${requestId}`,
          entry: { kind: RUN_STOPPED_ENTRY, data: {}, model: [] },
        },
        context,
      );
  }

  /** Data written by an older compatible Runtime is described by the versions that now write it. */
  private async recordCurrentVersions(context: Context) {
    const current = copyJson(DURABLE_VERSION_BASELINE);
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanConversations({}, 100, cursor, context);
      for (const { id } of page.items) {
        const admission = await this.harness.snapshot(AdmissionDoc, id, context);
        if (!admission || sameJson(admission.manifest, current)) continue;
        assertReadableAdmission(admission);
        const target = await this.durableHarness.conversation(id, context);
        if (!target) throw new Error("The durable conversation is unavailable.");
        await target.commit(async (tx) => {
          (await tx.doc(AdmissionDoc, id)).manifest = copyJson(current);
        }, context);
      }
      cursor = page.next;
    } while (cursor);
  }

  private async recoverAdmissions(context: Context) {
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanConversations({}, 100, cursor, context);
      for (const conversation of page.items) {
        const admission = await this.harness.snapshot(AdmissionDoc, conversation.id, context);
        for (const binding of admission?.commands ?? []) {
          if (binding.pending === undefined) continue;
          // SAFETY: the versioned admission document stores validated internal command drafts.
          const draft = binding.pending as PersistentConversationCommand;
          if (
            draft.requestId !== binding.requestId ||
            (draft.conversationId !== undefined && draft.conversationId !== conversation.id) ||
            commandDigest(binding.pending) !== binding.digest
          )
            throw new Error("Invalid pending command binding; preserve the dataset.");
          const command =
            conversation.id === this.conversation.id
              ? draft
              : { ...draft, conversationId: conversation.id };
          const bind =
            command.type === "abort" && command.run
              ? await this.commandHandlers.beforeCommandAdmission?.(command, context)
              : undefined;
          const executionContext = bind ? withJournalAppendMutation(context, bind) : context;
          await this.executeAndComplete(conversation.id, command, executionContext);
        }
      }
      cursor = page.next;
    } while (cursor);
  }

  private async executeAndComplete(
    targetId: ConversationId,
    command: PersistentConversationCommand,
    context: Context,
  ): Promise<JsonValue> {
    let receipt;
    try {
      receipt = await this.executeCommand(command, context);
    } catch (error) {
      if (!(error instanceof CommandRefusal)) throw error;
      receipt = refusalReceipt(command.requestId, error);
    }
    await this.completeAdmission(targetId, command.requestId, receipt, context);
    return receipt;
  }

  private async completeAdmission(
    targetId: ConversationId,
    requestId: string,
    receipt: JsonValue,
    context: Context,
  ) {
    const target = await this.durableHarness.conversation(targetId, context);
    if (!target) throw new Error("Command conversation is unavailable.");
    return target.commit(async (tx) => {
      const admission = await tx.doc(AdmissionDoc, targetId);
      const command = admission.commands.find((candidate) => candidate.requestId === requestId);
      if (command) {
        // SAFETY: only validated command drafts are stored by this admission boundary.
        const pending = command.pending as PersistentConversationCommand | undefined;
        delete command.pending;
        command.receipt = receipt;
        if (pending?.type === "input" && pending.attachments?.length) {
          const attachments = await tx.doc(ConversationAttachmentsDoc, targetId);
          const input = attachments.inputs.find((candidate) => candidate.requestId === requestId);
          // SAFETY: executeCommand returns the Pi Durable input receipt or the explicit busy rejection.
          const accepted = receipt as { submissionId?: number };
          if (input && accepted.submissionId !== undefined)
            input.submissionId = accepted.submissionId;
        }
      }
    }, context);
  }

  /**
   * Writes the history a branch carries over into this new conversation, once. Its owner's
   * messages stay the owner's: each gets the authenticated input binding a sent message has.
   * The entries are records only; no task comes along, so nothing they did runs again.
   */
  seedBranch(
    seed: BranchSeed,
    context: Context,
    hooks: {
      bindCustody?(): void;
      /** Runs in the seeding commit; `through` is the last entry the branch carries. */
      prepare?(tx: Tx, conversationId: ConversationId, through: EntryId | undefined): Promise<void>;
    },
  ): Promise<void> {
    if (this.closed) return Promise.reject(new Error("The persistent conversation is closed."));
    const operation = this.line.then(async () => {
      await this.activate(context);
      const id = this.conversation.id;
      const digest = createHash("sha256")
        .update(JSON.stringify(canonical(copyJson(seed, { omitUndefinedProperties: true }))))
        .digest("hex");
      await this.durableConversation.commit(
        async (tx) => {
          const admission = await tx.doc(AdmissionDoc, id);
          const existing = admission.commands.find((item) => item.requestId === seed.requestId);
          if (existing) {
            if (existing.digest !== digest) throw new ConversationCommandConflict(seed.requestId);
            return;
          }
          if (
            admission.commands.length !== 1 ||
            (await tx.scanEntries({ conversationId: id }, 1)).items.length
          )
            throw new Error("A branch is written only into the conversation created for it.");
          const owners = await tx.doc(OwnerCommandIndexDoc, id);
          const attachments = await tx.doc(ConversationAttachmentsDoc, id);
          const ids = new Map<number, EntryId>();
          const copied = (original: number) => {
            const exact = ids.get(original);
            if (exact !== undefined) return exact;
            // A head names the first entry it keeps; the first copied one at or after it stands in.
            const after = [...ids]
              .filter(([from]) => from >= original)
              .sort(([a], [b]) => a - b)[0];
            return after?.[1];
          };
          for (const [index, entry] of seed.entries.entries()) {
            const edits = (entry.edits ?? []).flatMap((edit) => {
              const target = ids.get(edit.target);
              return target === undefined ? [] : [{ ...edit, target }];
            });
            const head = entry.head === undefined ? undefined : (copied(entry.head) ?? "self");
            const draft = { kind: entry.kind, model: entry.model, data: entry.data, edits };
            const record = await tx.appendEntry(
              id,
              head === undefined ? draft : { ...draft, head },
            );
            ids.set(entry.id, record.id);
            if (!entry.owner) continue;
            const requestId = `${seed.requestId}:message:${index}`;
            const submission = await tx.createSubmission({
              conversationId: id,
              type: "input",
              requestId: `owner:${requestId}`,
              status: "unanswered",
              entry: record.id,
              reason: "branched",
            });
            admission.commands.push({
              requestId,
              digest,
              receipt: { submissionId: submission.id },
            });
            owners.inputs.push(requestId);
            if (entry.owner.attachments.length)
              attachments.inputs.push({
                requestId,
                references: copyJson(entry.owner.attachments),
                submissionId: submission.id,
              });
          }
          (await tx.doc(ConversationMetadataDoc, id)).title = seed.title;
          await hooks.prepare?.(tx, id, [...ids.values()].at(-1));
          admission.commands.push({
            requestId: seed.requestId,
            digest,
            receipt: { status: "seeded" },
          });
        },
        withJournalAppendMutation(context, () => hooks.bindCustody?.()),
      );
    });
    this.line = operation.catch(() => {});
    return operation;
  }

  async taskRecord(conversationId: ConversationId, id: TaskId, context: Context) {
    const task = await this.storage.task(id, context);
    if (task && task.conversationId !== conversationId)
      throw new Error("Task belongs to another conversation.");
    return task;
  }

  async submissionRecord(conversationId: ConversationId, id: SubmissionId, context: Context) {
    const submission = await this.storage.submission(id, context);
    if (submission && submission.conversationId !== conversationId)
      throw new Error("Submission belongs to another conversation.");
    return submission;
  }

  async submissionRecords(conversationId: ConversationId, context: Context) {
    const records = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanSubmissions({ conversationId }, 200, cursor, context);
      records.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return records;
  }

  /** Every conversation in this session, with the conversation that created it, if any. */
  async conversationRecords(context: Context) {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    const records = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanConversations({}, 200, cursor, context);
      records.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return records;
  }

  async taskRecords(conversationId: ConversationId, context: Context) {
    const records = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanTasks({ conversationId }, 200, cursor, context);
      records.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return records;
  }

  async submissionStatus(id: SubmissionId, context: Context) {
    const submission = await this.durableHarness.submission(id, context);
    return submission?.status(context);
  }

  /** Await one admitted owner input without exposing the mutable harness. */
  async waitForSubmission(conversationId: ConversationId, id: SubmissionId, context: Context) {
    const record = await this.submissionRecord(conversationId, id, context);
    if (!record) return undefined;
    const submission = await this.durableHarness.submission(id, context);
    return submission?.wait(context);
  }

  /** Only payload-bound owner input commands establish authority; Pi Durable user-role text does not. */
  /** Newest authenticated local owner input while already inside a conversation transaction. */
  async latestOwnerEntryIn(tx: Tx, conversationId: ConversationId): Promise<EntryId | undefined> {
    const index = await tx.doc(OwnerCommandIndexDoc, conversationId);
    const admission = await tx.doc(AdmissionDoc, conversationId);
    for (const requestId of [...index.inputs].reverse()) {
      const command = admission.commands.find((item) => item.requestId === requestId);
      if (!command) throw new Error("Owner input command binding is unavailable.");
      const receipt = inputReceiptSchema.safeParse(command.receipt);
      const submission = await tx.submissionByRequest(conversationId, `owner:${requestId}`);
      if (!submission || submission.type !== "input" || submission.entry === undefined) continue;
      if (receipt.success && receipt.data.submissionId !== submission.id)
        throw new Error("Owner input receipt binding changed.");
      const entry = await tx.entry(UserEntry, submission.entry);
      if (!entry) throw new Error("Owner input entry is unavailable.");
      return entry.id;
    }
    return undefined;
  }

  async ownerInputs(
    context: Context,
    conversationId: ConversationId = this.conversation.id,
    ancestry = new Set<number>(),
  ): Promise<AuthenticatedOwnerInput[]> {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    if (ancestry.has(conversationId)) throw new Error("Fork owner provenance contains a cycle.");
    const visited = new Set(ancestry).add(conversationId);
    const admission = await this.durableHarness.snapshot(AdmissionDoc, conversationId, context);
    if (!admission) throw new Error("Owner admission is unavailable.");
    const index = await this.durableHarness.snapshot(OwnerCommandIndexDoc, conversationId, context);
    if (!index) throw new Error("Owner input authentication is unavailable.");
    const times = await this.durableHarness.snapshot(OwnerInputTimesDoc, conversationId, context);
    const inputs: AuthenticatedOwnerInput[] = [];
    const fork = await this.durableHarness.snapshot(ConversationForkDoc, conversationId, context);
    for (const reference of fork?.ownerInputs ?? []) {
      // SAFETY: fork provenance IDs are captured from authenticated submissions in the branch admission transaction.
      const sourceId = reference.conversationId as ConversationId;
      const source = (await this.ownerInputs(context, sourceId, visited)).find(
        (input) =>
          input.entry.id === reference.entryId && input.submission.id === reference.submissionId,
      );
      if (!source || !(await this.storage.entry(conversationId, source.entry.id, context)))
        throw new Error("Fork owner provenance changed.");
      inputs.push(source);
    }
    for (const requestId of index.inputs) {
      const command = admission.commands.find((item) => item.requestId === requestId);
      if (!command) throw new Error("Owner input command binding is unavailable.");
      const receipt = inputReceiptSchema.safeParse(command.receipt);
      if (!receipt.success && !pendingInputSchema.safeParse(command.pending).success) continue;
      const submission = await this.submissionByRequest(
        `owner:${command.requestId}`,
        context,
        conversationId,
      );
      if (!submission || submission.type !== "input" || submission.entry === undefined) continue;
      if (receipt.success && receipt.data.submissionId !== submission.id)
        throw new Error("Owner input receipt binding changed.");
      const stored = await this.storage.entry(conversationId, submission.entry, context);
      if (!stored || !UserEntry.is(stored.entry))
        throw new Error("Owner input entry is unavailable.");
      const input: AuthenticatedOwnerInput = {
        requestId: command.requestId,
        submission: { ...submission, entry: submission.entry },
        entry: stored.entry,
      };
      const submittedAt = times?.submittedAt[command.requestId];
      if (submittedAt !== undefined) input.submittedAt = submittedAt;
      inputs.push(input);
    }
    const backgrounds = await this.durableHarness.snapshot(
      OwnerBackgroundDoc,
      conversationId,
      context,
    );
    for (const command of backgrounds?.commands ?? []) {
      if (command.entryId === undefined) continue;
      const submission = await this.storage.submissionByRequest(
        conversationId,
        `owner-background:${command.requestId}`,
        context,
      );
      if (
        !submission ||
        submission.type !== "write" ||
        submission.status !== "done" ||
        submission.id !== command.submissionId ||
        submission.entry !== command.entryId
      )
        throw new Error("Background owner receipt binding changed.");
      const stored = await this.storage.entry(conversationId, submission.entry, context);
      if (
        !stored ||
        !UserEntry.is(stored.entry) ||
        stored.entry.model?.length !== 1 ||
        stored.entry.model[0]?.role !== "user" ||
        JSON.stringify(stored.entry.model[0].content) !== JSON.stringify(command.prompt)
      )
        throw new Error("Background owner entry binding changed.");
      inputs.push({ requestId: command.requestId, submission, entry: stored.entry });
    }
    const task = (await this.durableHarness.snapshot(OwnerTaskDoc, conversationId, context))?.task;
    const submission = task
      ? await this.storage.submissionByRequest(conversationId, task.inputRequestId, context)
      : undefined;
    // The coordinator submits the helper's first input after the admission that recorded the task.
    if (task && submission?.entry !== undefined) {
      const stored = await this.storage.entry(conversationId, submission.entry, context);
      if (
        submission.type !== "input" ||
        !stored ||
        !UserEntry.is(stored.entry) ||
        stored.entry.model?.length !== 1 ||
        stored.entry.model[0]?.role !== "user" ||
        JSON.stringify(stored.entry.model[0].content) !== JSON.stringify(task.prompt)
      )
        throw new Error("Owner task binding changed.");
      inputs.push({
        requestId: task.requestId,
        submission: { ...submission, entry: submission.entry },
        entry: stored.entry,
      });
    }
    inputs.sort((left, right) => left.entry.id - right.entry.id);
    return inputs;
  }

  async ownerResponses(
    context: Context,
    conversationId: ConversationId = this.conversation.id,
  ): Promise<readonly { requestId: string; digest: string }[]> {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    const admission = await this.durableHarness.snapshot(AdmissionDoc, conversationId, context);
    const index = await this.durableHarness.snapshot(OwnerCommandIndexDoc, conversationId, context);
    if (!admission || !index) throw new Error("Owner response authentication is unavailable.");
    return index.responses.map((requestId) => {
      const command = admission.commands.find((item) => item.requestId === requestId);
      if (!command || command.receipt === undefined)
        throw new Error("Owner response command binding is unavailable.");
      return { requestId, digest: command.digest };
    });
  }

  async submissionByRequest(
    requestId: string,
    context: Context,
    conversationId: ConversationId = this.conversation.id,
  ): Promise<SubmissionRecord | undefined> {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    return this.storage.submissionByRequest(conversationId, requestId, context);
  }

  async readConversation(
    id: ConversationId,
    context: Context,
  ): Promise<Pick<Conversation, "id" | "agent" | "entries" | "context" | "watch"> | undefined> {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    return this.durableHarness.conversation(id, context);
  }

  /** Abort one background task without stopping a later foreground generation. */
  async abortBackgroundTask(id: ConversationId, taskId: TaskId, context: Context) {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    const task = await this.durableHarness.getTask(taskId, context);
    if (!task || task.conversationId !== id || !task.background)
      throw new Error("Task is not background work of this conversation.");
    await this.durableHarness.abortTask(taskId, context);
  }

  /** Trusted executor controls remain separate from the observation facade. */
  async controlConversation(
    id: ConversationId,
    context: Context,
  ): Promise<
    | Pick<Conversation, "id" | "agent" | "abort" | "compact" | "commit" | "submit" | "waitForIdle">
    | undefined
  > {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    return this.durableHarness.conversation(id, context);
  }

  async documentKeys(
    kind: string,
    conversationId: ConversationId,
    context: Context,
  ): Promise<string[]> {
    if (this.closed) throw new Error("The persistent conversation is closed.");
    const keys: string[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanDocuments(
        {
          kind,
          scope: { kind: "conversation", conversationId },
          at: "current",
        },
        100,
        cursor,
        context,
      );
      for (const document of page.items) if (document.key !== undefined) keys.push(document.key);
      cursor = page.next;
    } while (cursor);
    return keys;
  }

  async close(context: Context) {
    this.closed = true;
    await this.line;
    await this.durableHarness.close(context);
  }
}

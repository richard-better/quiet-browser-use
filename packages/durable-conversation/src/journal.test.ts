import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createSession,
  defineDoc,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type EntryId,
  type Id,
  type Storage,
  type StorageWrite,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { commitWrites, registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { onCommits } from "./conversation";
import {
  decodeJournalWrites,
  JournalStorage,
  withJournalAppendMutation,
  type JournalCommit,
  type JournalPersistence,
} from "./journal";

const context = BACKGROUND_CONTEXT;

class SqliteJournal implements JournalPersistence {
  private readonly database = new Database(":memory:");
  failure: Error | undefined;
  /** The commits whose append ran a bound mutation, by seq. */
  readonly mutated: number[] = [];

  constructor() {
    this.database.exec("CREATE TABLE journal (seq INTEGER PRIMARY KEY, writes TEXT NOT NULL)");
  }

  read(): readonly JournalCommit[] {
    return this.database
      .query<{ seq: number; writes: string }, []>("SELECT seq, writes FROM journal ORDER BY seq")
      .all()
      .map((row) => ({ seq: row.seq, writes: decodeJournalWrites(row.writes) }));
  }

  readAfter(after: number): readonly JournalCommit[] {
    return this.read().filter((commit) => commit.seq > after);
  }

  append(seq: number, writes: readonly StorageWrite[], mutation?: () => void): void {
    this.database.transaction(() => {
      this.database.query("INSERT INTO journal VALUES (?, ?)").run(seq, JSON.stringify(writes));
      if (this.failure !== undefined) throw this.failure;
      if (mutation) {
        mutation();
        this.mutated.push(seq);
      }
    })();
  }

  dispose(): void {
    this.database.close();
  }
}

/** Every read comes from a fresh replay, so upstream expectations also exercise persisted state. */
class ReopenedJournalStorage implements Storage {
  private closed = false;

  constructor(
    private readonly writer: JournalStorage,
    private readonly persistence: JournalPersistence,
  ) {}

  mintId = <I extends Id<string>>(): Promise<I> => this.writer.mintId<I>();

  commit = (...args: Parameters<Storage["commit"]>) => this.writer.commit(...args);
  conversation = (...args: Parameters<Storage["conversation"]>) =>
    this.read((view) => view.conversation(...args));
  scanConversations = (...args: Parameters<Storage["scanConversations"]>) =>
    this.read((view) => view.scanConversations(...args));
  entry(
    ...args: [EntryId, Context] | [ConversationId, EntryId, Context]
  ): ReturnType<Storage["entry"]> {
    return this.read((view) => (args.length === 2 ? view.entry(...args) : view.entry(...args)));
  }
  findLatestHeadMarker = (...args: Parameters<Storage["findLatestHeadMarker"]>) =>
    this.read((view) => view.findLatestHeadMarker(...args));
  scanEntries = (...args: Parameters<Storage["scanEntries"]>) =>
    this.read((view) => view.scanEntries(...args));
  task = (...args: Parameters<Storage["task"]>) => this.read((view) => view.task(...args));
  scanTasks = (...args: Parameters<Storage["scanTasks"]>) =>
    this.read((view) => view.scanTasks(...args));
  submission = (...args: Parameters<Storage["submission"]>) =>
    this.read((view) => view.submission(...args));
  scanSubmissions = (...args: Parameters<Storage["scanSubmissions"]>) =>
    this.read((view) => view.scanSubmissions(...args));
  submissionByRequest = (...args: Parameters<Storage["submissionByRequest"]>) =>
    this.read((view) => view.submissionByRequest(...args));
  findDocument = (...args: Parameters<Storage["findDocument"]>) =>
    this.read((view) => view.findDocument(...args));
  document = (...args: Parameters<Storage["document"]>) =>
    this.read((view) => view.document(...args));
  scanDocuments = (...args: Parameters<Storage["scanDocuments"]>) =>
    this.read((view) => view.scanDocuments(...args));

  async close(closeContext: Context): Promise<void> {
    this.closed = true;
    await this.writer.close(closeContext);
  }

  private async read<T>(use: (view: JournalStorage) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Storage is closed");
    const view = await JournalStorage.open(this.persistence, context);
    try {
      return await use(view);
    } finally {
      await view.close(context);
    }
  }
}

registerStorageConformance(
  { describe, expect, it: test },
  "reopened SQLite journal conformance",
  async (use) => {
    const persistence = new SqliteJournal();
    const storage = new ReopenedJournalStorage(
      await JournalStorage.open(persistence, context),
      persistence,
    );
    try {
      await use(storage);
    } finally {
      await storage.close(context);
      persistence.dispose();
    }
  },
);

const counter = (kind: string) =>
  defineDoc<{ count: number }>({
    kind,
    version: 1,
    scope: "session",
    initial: () => ({ count: 0 }),
    checkpointWhen: () => false,
  });
const COUNTERS = [counter("test.first"), counter("test.second"), counter("test.third")];

describe("application-owned Pi journal", () => {
  test("binds a mutation to its own commit when the session stores commits together", async () => {
    const persistence = new SqliteJournal();
    const storage = await JournalStorage.open(persistence, context);
    // Holds the first storage call, so the commits that arrive meanwhile go out together.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const calls: number[] = [];
    const commit = storage.commit.bind(storage);
    spyOn(storage, "commit").mockImplementation(async (...args) => {
      calls.push(args[0].length);
      if (calls.length === 1) await held;
      return commit(...args);
    });
    const session = createSession(storage);
    try {
      const increment = (index: number) => (tx: Tx) =>
        tx.doc(COUNTERS[index]!).then((doc) => void doc.count++);
      const bound = withJournalAppendMutation(context, () => {});
      const committed = Promise.all([
        session.commit(increment(0), context),
        session.commit(increment(1), context),
        session.commit(increment(2), bound),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      release();
      await committed;
      expect(calls).toEqual([1, 2]);
      expect(persistence.mutated).toEqual([3]);
    } finally {
      await session.close(context);
      persistence.dispose();
    }
  });

  test("a commit listener that throws keeps getting commits", async () => {
    const persistence = new SqliteJournal();
    const session = createSession(await JournalStorage.open(persistence, context));
    try {
      const seen: number[] = [];
      const error = spyOn(console, "error").mockImplementation(() => {});
      const stop = onCommits(session, ({ seq }) => {
        seen.push(Number(seq));
        if (seen.length === 1) throw new Error("listener failed");
      });
      for (const index of [0, 1])
        await session.commit(
          (tx: Tx) => tx.doc(COUNTERS[index]!).then((doc) => void doc.count++),
          context,
        );
      // Commit observers run a microtask after publication.
      await new Promise((resolve) => setTimeout(resolve, 0));
      stop();
      error.mockRestore();
      expect(seen).toEqual([1, 2]);
    } finally {
      await session.close(context);
      persistence.dispose();
    }
  });

  test("a replayed copy catches up with what another storage wrote since", async () => {
    const persistence = new SqliteJournal();
    const writer = await JournalStorage.open(persistence, context);
    const follower = await JournalStorage.open(persistence, context);
    try {
      expect(await follower.conversation(ROOT_CONVERSATION_ID, context)).toBeUndefined();
      await commitWrites(
        writer,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        context,
      );
      expect(follower.catchUp()).toBe(true);
      expect(await follower.conversation(ROOT_CONVERSATION_ID, context)).toEqual({
        id: ROOT_CONVERSATION_ID,
      });
      // Nothing new: catching up again applies nothing.
      expect(follower.catchUp()).toBe(true);
    } finally {
      await follower.close(context);
      await writer.close(context);
      persistence.dispose();
    }
  });

  test("persists before resolving commit so an enclosing fence can reject synchronously", async () => {
    const persistence = new SqliteJournal();
    const storage = await JournalStorage.open(persistence, context);
    try {
      const committed = commitWrites(
        storage,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        context,
      );
      expect(persistence.read()).toEqual([
        { seq: 1, writes: [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }] },
      ]);
      expect(Number(await committed)).toBe(1);
    } finally {
      await storage.close(context);
      persistence.dispose();
    }
  });

  test("a failed atomic append leaves both the live view and replay unchanged and permits retry", async () => {
    const persistence = new SqliteJournal();
    const storage = await JournalStorage.open(persistence, context);
    try {
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        context,
      );
      const entryId = await storage.mintId<EntryId>();
      const taskId = await storage.mintId<TaskId<JsonValue>>();
      const writes = [
        {
          type: "entry",
          value: { id: entryId, conversationId: ROOT_CONVERSATION_ID, kind: "message" },
        },
        {
          type: "task",
          value: {
            id: taskId,
            conversationId: ROOT_CONVERSATION_ID,
            kind: "checkpointed.effect",
            version: 1,
            input: null,
            state: {
              status: "running",
              checkpoint: { phase: "effect", request: "stable-request" },
            },
            background: false,
            abortRequested: false,
          },
        },
      ] as const satisfies readonly StorageWrite[];
      const failure = new Error("ownership fence rejected the write");
      persistence.failure = failure;
      await expect(commitWrites(storage, writes, context)).rejects.toBe(failure);
      expect(await storage.entry(entryId, context)).toBeUndefined();
      expect(await storage.task(taskId, context)).toBeUndefined();
      expect(persistence.read()).toHaveLength(1);
      const replay = await JournalStorage.open(persistence, context);
      try {
        expect(await replay.entry(entryId, context)).toBeUndefined();
        expect(await replay.task(taskId, context)).toBeUndefined();
      } finally {
        await replay.close(context);
      }
      persistence.failure = undefined;
      expect(Number(await commitWrites(storage, writes, context))).toBe(2);
      const committedEntry = await storage.entry(entryId, context);
      expect(committedEntry?.entry).toEqual(writes[0]!.value);
      expect(Number(committedEntry?.commitSeq)).toBe(2);
      expect(await storage.task(taskId, context)).toEqual(writes[1]!.value);
      expect(persistence.read()).toHaveLength(2);
    } finally {
      await storage.close(context);
      persistence.dispose();
    }
  });

  test("rejects an invalid mixed batch before appending any marker", async () => {
    const persistence = new SqliteJournal();
    const storage = await JournalStorage.open(persistence, context);
    try {
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        context,
      );
      const entryId = await storage.mintId<EntryId>();
      await expect(
        commitWrites(
          storage,
          [
            {
              type: "entry",
              value: { id: entryId, conversationId: ROOT_CONVERSATION_ID, kind: "message" },
            },
            { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
          ],
          context,
        ),
      ).rejects.toThrow("already belongs to conversation");
      expect(persistence.read()).toHaveLength(1);
      expect(await storage.entry(entryId, context)).toBeUndefined();
    } finally {
      await storage.close(context);
      persistence.dispose();
    }
  });

  test("restores task checkpoints and advances sequences and IDs from the persisted journal", async () => {
    const persistence = new SqliteJournal();
    let storage = await JournalStorage.open(persistence, context);
    try {
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
        context,
      );
      const taskId = await storage.mintId<TaskId<JsonValue>>();
      await commitWrites(
        storage,
        [
          {
            type: "task",
            value: {
              id: taskId,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "checkpointed.effect",
              version: 1,
              input: { destination: "inbox" },
              state: {
                status: "running",
                checkpoint: { phase: "effect", request: "stable-request" },
              },
              memos: { intent: { status: "prepared", receipt: "receipt-1" } },
              background: false,
              abortRequested: false,
            },
          },
        ],
        context,
      );
      await storage.close(context);
      storage = await JournalStorage.open(persistence, context);
      const restored = await storage.task(taskId, context);
      expect(restored?.state).toEqual({
        status: "running",
        checkpoint: { phase: "effect", request: "stable-request" },
      });
      expect(restored?.memos).toEqual({ intent: { status: "prepared", receipt: "receipt-1" } });
      const entryId = await storage.mintId<EntryId>();
      expect(Number(entryId)).toBe(taskId + 1);
      expect(
        Number(
          await commitWrites(
            storage,
            [
              {
                type: "entry",
                value: { id: entryId, conversationId: ROOT_CONVERSATION_ID, kind: "message" },
              },
            ],
            context,
          ),
        ),
      ).toBe(3);
    } finally {
      await storage.close(context);
      persistence.dispose();
    }
  });

  test("rejects corrupt, repeated, and out-of-order journal sequences rather than opening a partial view", async () => {
    for (const sequences of [[0], [1.5], [Number.MAX_SAFE_INTEGER + 1], [1, 1], [2, 1]]) {
      await expect(
        JournalStorage.open(
          { read: () => sequences.map((seq) => ({ seq, writes: [] })), append() {} },
          context,
        ),
      ).rejects.toThrow("sequence");
    }
  });

  test("rejects malformed persisted JSON and non-batch journal payloads", () => {
    expect(() => decodeJournalWrites("{truncated")).toThrow();
    expect(() => decodeJournalWrites('{"writes":[]}')).toThrow("must be an array");
  });
});

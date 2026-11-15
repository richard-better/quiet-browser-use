import type { Context } from "@earendil-works/chord/context";
import { createContextKey, withContextValue } from "@earendil-works/chord/context";
import {
  createSession,
  type CommitResult,
  type Seq,
  type Storage,
  type StorageWrite,
} from "@earendil-works/pi-durable";
import {
  MemoryStorage,
  type PreparedMemoryCommit,
} from "@earendil-works/pi-durable/storage/memory";

const appendMutation = createContextKey<() => void>("Quiet journal admission mutation");

/** Bind product custody in the same fenced transaction as one Pi Durable admission commit. */
export function withJournalAppendMutation(context: Context, mutation: () => void): Context {
  return withContextValue(appendMutation, mutation, context);
}

export interface JournalCommit {
  readonly seq: number;
  readonly writes: readonly StorageWrite[];
}

export interface JournalPersistence {
  /**
   * Complete commits in sequence order, scoped to one durable session. Replay applies each commit
   * as it comes, so a persistence can decode them a page at a time instead of holding a whole
   * journal, which runs to hundreds of megabytes, decoded at once.
   */
  read(): Iterable<JournalCommit>;
  /** The commits after `seq`, in order; lets a replayed copy catch up without replaying all. */
  readAfter?(seq: number): Iterable<JournalCommit>;
  /** Synchronously append the complete batch atomically, or throw without persisting any of it. */
  append(seq: number, writes: readonly StorageWrite[], mutation?: () => void): void;
  /** Release resources owned by this journal, never the enclosing application database. */
  close?(): void;
}

/** Decode a batch written by this application's journal, never arbitrary caller-supplied JSON. */
export function decodeJournalWrites(serialized: string): readonly StorageWrite[] {
  const writes: unknown = JSON.parse(serialized);
  if (!Array.isArray(writes)) throw new Error("Journal writes must be an array");
  // SAFETY: Only internally serialized commits enter here; replay validates each batch with prepareCommit.
  return writes as readonly StorageWrite[];
}

/** Journal storage holds every document in memory, so sessions over it cache none and hold no timer. */
export const JOURNAL_DOCUMENT_RETENTION_MS = 0;

/** A session over journal storage. */
export function journalSession(storage: Storage) {
  return createSession(storage, { documentRetentionMs: JOURNAL_DOCUMENT_RETENTION_MS });
}

/** A replayed in-memory view of commits owned and fenced by the application database. */
export class JournalStorage implements Storage {
  private readonly memory = new MemoryStorage();
  private closed = false;
  /** The last commit applied. */
  private sequence = 0;

  private constructor(private readonly persistence: JournalPersistence) {}

  static async open(persistence: JournalPersistence, context: Context): Promise<JournalStorage> {
    const storage = new JournalStorage(persistence);
    try {
      storage.apply(persistence.read());
      return storage;
    } catch (error) {
      await storage.close(context).catch(() => {});
      throw error;
    }
  }

  private apply(commits: Iterable<JournalCommit>) {
    for (const commit of commits) {
      if (!Number.isSafeInteger(commit.seq) || commit.seq < 1) {
        throw new Error(`Invalid journal commit sequence ${commit.seq}`);
      }
      // SAFETY: A positive safe integer from the journal decoder is the erased Seq representation.
      const seq = commit.seq as Seq;
      this.memory.prepareCommit(commit.writes, seq).apply();
      this.sequence = commit.seq;
    }
  }

  /**
   * Applies the commits written since this copy was read, for a reader that follows a journal
   * another storage writes. Without `readAfter` it cannot, and says so.
   */
  catchUp(): boolean {
    if (this.closed || !this.persistence.readAfter) return false;
    this.apply(this.persistence.readAfter(this.sequence));
    return true;
  }

  /**
   * Appends each batch with the mutation its own commit bound (`contexts`, one per batch), then
   * applies it; stops at the first batch Pi Durable's checks refuse, keeping the ones before it.
   */
  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    context: Context,
    contexts?: readonly Context[],
  ): Promise<CommitResult> {
    // A mutation binds to one commit; with several batches, only per-batch contexts say which.
    if (batches.length > 1 && !contexts && context.value(appendMutation))
      throw new Error("Journal storage needs each batch's commit context");
    const seqs: Seq[] = [];
    try {
      for (const [index, writes] of batches.entries()) {
        let prepared: PreparedMemoryCommit;
        try {
          prepared = this.memory.prepareCommit(writes);
        } catch (error) {
          return { stored: seqs.length, refused: error };
        }
        const own = contexts?.[index] ?? context;
        this.persistence.append(prepared.seq, prepared.writes, own.value(appendMutation));
        seqs.push(prepared.apply());
        this.sequence = prepared.seq;
      }
      return { stored: seqs.length };
    } finally {
      for (const [index, seq] of seqs.entries()) receive(index, seq);
    }
  }

  readonly mintId = this.memory.mintId.bind(this.memory);
  readonly conversation = this.memory.conversation.bind(this.memory);
  readonly scanConversations = this.memory.scanConversations.bind(this.memory);
  readonly entry = this.memory.entry.bind(this.memory);
  readonly findLatestHeadMarker = this.memory.findLatestHeadMarker.bind(this.memory);
  readonly scanEntries = this.memory.scanEntries.bind(this.memory);
  readonly task = this.memory.task.bind(this.memory);
  readonly scanTasks = this.memory.scanTasks.bind(this.memory);
  readonly submission = this.memory.submission.bind(this.memory);
  readonly scanSubmissions = this.memory.scanSubmissions.bind(this.memory);
  readonly submissionByRequest = this.memory.submissionByRequest.bind(this.memory);
  readonly findDocument = this.memory.findDocument.bind(this.memory);
  readonly document = this.memory.document.bind(this.memory);
  readonly scanDocuments = this.memory.scanDocuments.bind(this.memory);

  async close(context: Context): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.memory.close(context);
    this.persistence.close?.();
  }
}

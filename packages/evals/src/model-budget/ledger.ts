import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import {
  SpendCapReached,
  costOf,
  priceOf,
  type TokenUsage,
  type PlannedCalls,
  type ModelPrice,
} from "@quietlabs/development-support/spend-guard";

const LEASE_MS = 15_000;
const identitySchema = z
  .object({
    stateRoot: z.string().min(1),
    generation: z.uuid(),
    sourceSha: z.string().min(1),
    sourceDiff: z.string().min(1),
  })
  .strict();
const limitsSchema = z
  .array(
    z
      .object({
        model: z.string().min(1),
        api: z.string().min(1),
        inputTokens: z.number().int().positive().safe(),
        outputTokens: z.number().int().nonnegative().safe(),
        cacheWriteUsdPerMillion: z.number().finite().nonnegative().default(0),
      })
      .strict(),
  )
  .min(1);
const ratesSchema = z.object({
  inputUsdPerMillion: z.number().finite().nonnegative(),
  outputUsdPerMillion: z.number().finite().nonnegative(),
  cachedInputUsdPerMillion: z.number().finite().nonnegative().optional(),
});
const priceSchema = ratesSchema.extend({
  provider: z.string().min(1),
  source: z.string().min(1),
  uncertain: z.boolean().optional(),
  maxOutputTokens: z.number().int().positive().safe().optional(),
  longInput: ratesSchema
    .extend({ inputTokensAbove: z.number().int().positive().safe() })
    .optional(),
});
const metadataSchema = z
  .object({
    protocol: z.literal(1),
    identity: identitySchema,
    limits: limitsSchema,
    quotes: z.record(z.string(), priceSchema),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.limits.map((limit) => limit.model)).size === value.limits.length &&
      value.limits.every((limit) => Object.hasOwn(value.quotes, limit.model)),
    "Each bounded model needs one immutable quote.",
  );
const participantSchema = z.discriminatedUnion("role", [
  z
    .object({
      role: z.literal("runtime"),
      ownerId: z.string().min(1),
      datasetId: z.string().min(1),
    })
    .strict(),
  z.object({ role: z.literal("collector") }).strict(),
]);
export type EvalBudgetIdentity = z.infer<typeof identitySchema>;
export type EvalModelLimit = z.infer<typeof limitsSchema>[number];
export type EvalBudgetScope =
  | { kind: "conversation"; operationNamespace: string }
  | { kind: "judge"; runId: string; caseId?: string };
export type EvalBudgetReservation = { id: string; model: string; bound: TokenUsage; usd: number };
type RunRow = {
  collector_id: string;
  id: string;
  cap: number;
  lease: number;
  state: string;
  reason: string | null;
};
type CaseRow = { id: string; allocation: number; state: string };
type RequestRow = {
  id: string;
  producer_id: string;
  case_id: string | null;
  state: string;
  bound: number;
  actual: number | null;
  usage: string | null;
};
type ProducerRow = { id: string; role: string; pid: number; lease: number; ended: number };

function micros(usd: number) {
  const value = Math.ceil(usd * 1_000_000);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid model-budget amount.");
  return value;
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (z.object({ code: z.literal("ESRCH") }).safeParse(error).success) return false;
    return true;
  }
}

/** Private authority shared by one isolated eval generation and its collector. No provider I/O in transactions. */
export class EvalBudgetLedger {
  private actorId?: string;
  private constructor(
    private readonly database: Database,
    readonly path: string,
    readonly identity: Readonly<EvalBudgetIdentity>,
    readonly limits: readonly Readonly<EvalModelLimit>[],
    private readonly quotes: z.infer<typeof metadataSchema>["quotes"],
    private readonly inode: number,
  ) {
    Object.freeze(identity);
    for (const limit of limits) Object.freeze(limit);
    Object.freeze(limits);
    for (const quote of Object.values(quotes)) {
      if (quote.longInput) Object.freeze(quote.longInput);
      Object.freeze(quote);
    }
    Object.freeze(quotes);
  }

  static create(
    path: string,
    identity: EvalBudgetIdentity,
    limits: readonly Omit<EvalModelLimit, "cacheWriteUsdPerMillion">[] | readonly EvalModelLimit[],
  ) {
    const quotes = Object.fromEntries(
      limits.map((limit) => {
        const quote = priceOf(limit.model);
        if (!quote) throw new Error(`Model budget has no quoted rate for ${limit.model}.`);
        return [limit.model, quote];
      }),
    );
    const metadata = metadataSchema.parse({ protocol: 1, identity, limits, quotes });
    if (resolve(identity.stateRoot) !== identity.stateRoot)
      throw new Error("Eval state must be canonical.");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (lstatSync(dirname(path)).isSymbolicLink() || lstatSync(dirname(path)).mode & 0o077)
      throw new Error("Eval budget directory must be private.");
    const fd = openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    closeSync(fd);
    const inode = lstatSync(path).ino;
    const database = new Database(path, { readwrite: true, create: false });
    try {
      if (lstatSync(path).ino !== inode) throw new Error("Eval budget changed while opening.");
      database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000");
      database.transaction(() => {
        database.exec(`CREATE TABLE budget_metadata(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL);
          CREATE TABLE budget_owner(id INTEGER PRIMARY KEY CHECK(id=1),owner_id TEXT NOT NULL,dataset_id TEXT NOT NULL);
          CREATE TABLE budget_producers(id TEXT PRIMARY KEY,role TEXT NOT NULL,pid INTEGER NOT NULL,lease INTEGER NOT NULL,ended INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE budget_runs(id TEXT PRIMARY KEY,collector_id TEXT NOT NULL,cap INTEGER NOT NULL,lease INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT);
          CREATE TABLE budget_cases(run_id TEXT NOT NULL,id TEXT NOT NULL,allocation INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(run_id,id));
          CREATE TABLE budget_claims(namespace TEXT PRIMARY KEY,run_id TEXT NOT NULL,case_id TEXT NOT NULL);
          CREATE TABLE budget_requests(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,case_id TEXT,producer_id TEXT NOT NULL,model TEXT NOT NULL,bound INTEGER NOT NULL,bound_usage TEXT NOT NULL,state TEXT NOT NULL,actual INTEGER,usage TEXT);
          CREATE INDEX budget_requests_run ON budget_requests(run_id);`);
        database.run("INSERT INTO budget_metadata VALUES(1,?)", [JSON.stringify(metadata)]);
      })();
      return new EvalBudgetLedger(
        database,
        path,
        metadata.identity,
        metadata.limits,
        metadata.quotes,
        lstatSync(path).ino,
      );
    } catch (error) {
      database.close();
      throw error;
    }
  }

  static open(path: string, identity: EvalBudgetIdentity) {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.mode & 0o077)
      throw new Error("Eval budget is not a private regular file.");
    const database = new Database(path, { readwrite: true, create: false });
    try {
      if (lstatSync(path).ino !== info.ino) throw new Error("Eval budget changed while opening.");
      database.exec("PRAGMA busy_timeout=1000");
      const row = database
        .query<{ value: string }, []>("SELECT value FROM budget_metadata WHERE id=1")
        .get();
      const metadata = metadataSchema.parse(JSON.parse(row?.value ?? "null"));
      if (JSON.stringify(metadata.identity) !== JSON.stringify(identitySchema.parse(identity)))
        throw new Error("Eval budget belongs to another installation generation.");
      return new EvalBudgetLedger(
        database,
        path,
        metadata.identity,
        metadata.limits,
        metadata.quotes,
        info.ino,
      );
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private cost(model: string, usage: TokenUsage, conservative = false) {
    const quote = this.quotes[model];
    if (!quote) throw new Error(`Model budget has no quoted rate for ${model}.`);
    const long =
      quote.longInput && usage.inputTokens > quote.longInput.inputTokensAbove
        ? quote.longInput
        : undefined;
    const price: ModelPrice = conservative
      ? {
          provider: quote.provider,
          source: quote.source,
          inputUsdPerMillion: Math.max(
            quote.inputUsdPerMillion,
            quote.cachedInputUsdPerMillion ?? 0,
            long?.inputUsdPerMillion ?? 0,
            long?.cachedInputUsdPerMillion ?? 0,
            this.limits.find((limit) => limit.model === model)?.cacheWriteUsdPerMillion ?? 0,
          ),
          outputUsdPerMillion: Math.max(quote.outputUsdPerMillion, long?.outputUsdPerMillion ?? 0),
        }
      : quote;
    return micros(costOf(price, usage));
  }
  private transaction<T>(operation: () => T): T {
    const check = () => {
      const info = lstatSync(this.path);
      if (!info.isFile() || info.ino !== this.inode || info.mode & 0o077)
        throw new Error("Eval budget authority was replaced or lost.");
    };
    check();
    return this.database
      .transaction(() => {
        check();
        return operation();
      })
      .immediate();
  }
  register(input: z.infer<typeof participantSchema>) {
    const participant = participantSchema.parse(input);
    const role = participant.role;
    if (this.actorId) throw new Error("Eval budget connection already has an identity.");
    const actor = this.transaction(() => {
      if (participant.role === "runtime") {
        const owner = this.database
          .query<{ owner_id: string; dataset_id: string }, []>(
            "SELECT owner_id,dataset_id FROM budget_owner WHERE id=1",
          )
          .get();
        if (
          owner &&
          (owner.owner_id !== participant.ownerId || owner.dataset_id !== participant.datasetId)
        )
          throw new Error("Eval Runtime belongs to another owner or dataset.");
        if (!owner)
          this.database.run("INSERT INTO budget_owner VALUES(1,?,?)", [
            participant.ownerId,
            participant.datasetId,
          ]);
      }
      const prior = this.database
        .query<ProducerRow, [string]>("SELECT * FROM budget_producers WHERE role=? AND ended=0")
        .all(role);
      if (prior.some((row) => row.lease > Date.now() && alive(row.pid)))
        throw new Error(`The eval ${role} already has a live budget participant.`);
      this.database.run("UPDATE budget_producers SET ended=1 WHERE role=?", [role]);
      const id = randomUUID();
      this.database.run("INSERT INTO budget_producers(id,role,pid,lease) VALUES(?,?,?,?)", [
        id,
        role,
        process.pid,
        Date.now() + LEASE_MS,
      ]);
      return id;
    });
    this.actorId = actor;
    return actor;
  }
  heartbeatProducer() {
    this.transaction(() => {
      const changed = this.database.run(
        "UPDATE budget_producers SET lease=? WHERE id=? AND ended=0",
        [Date.now() + LEASE_MS, this.producer().id],
      );
      if (changed.changes !== 1) throw new Error("Eval budget participant was fenced.");
    });
  }
  endProducer() {
    this.transaction(() =>
      this.database.run("UPDATE budget_producers SET ended=1 WHERE id=?", [this.producer(true).id]),
    );
  }
  private producer(finalizing = false) {
    const row = this.database
      .query<ProducerRow, [string]>("SELECT * FROM budget_producers WHERE id=?")
      .get(this.actorId ?? "");
    if (!row || row.pid !== process.pid || (!finalizing && (row.ended || row.lease <= Date.now())))
      throw new SpendCapReached("Eval model-budget participant is unavailable.");
    return row;
  }
  private controller(runId: string, finalizing = false) {
    const actor = this.producer(finalizing);
    const run = this.database
      .query<RunRow, [string]>("SELECT * FROM budget_runs WHERE id=?")
      .get(runId);
    if (actor.role !== "collector" || run?.collector_id !== actor.id)
      throw new Error("Eval run belongs to another collector.");
    return run;
  }
  bind(capUsd: number) {
    return this.transaction(() => {
      if (this.producer().role !== "collector")
        throw new Error("Only the collector binds an eval run.");
      const runtime = this.database
        .query<ProducerRow, []>("SELECT * FROM budget_producers WHERE role='runtime' AND ended=0")
        .all();
      if (runtime.length !== 1 || runtime[0]!.lease <= Date.now() || !alive(runtime[0]!.pid))
        throw new Error("The installation has not acknowledged enforced model budgeting.");
      if (
        this.database.query("SELECT 1 FROM budget_runs WHERE state='active'").get() ||
        this.database.query("SELECT 1 FROM budget_requests WHERE state='held'").get()
      )
        throw new Error("The previous eval budget has not settled.");
      const cap = Math.floor(capUsd * 1_000_000);
      if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error("Invalid eval model-spend cap.");
      const id = randomUUID();
      this.database.run("INSERT INTO budget_runs VALUES(?,?,?,?,'active',NULL)", [
        id,
        this.producer().id,
        cap,
        Date.now() + LEASE_MS,
      ]);
      return id;
    });
  }
  private active(runId: string) {
    const run = this.database
      .query<RunRow, [string]>("SELECT * FROM budget_runs WHERE id=?")
      .get(runId);
    if (!run || run.state !== "active" || run.lease <= Date.now())
      throw new SpendCapReached(run?.reason ?? "Eval model-budget authority is closed or expired.");
    const collector = this.database
      .query<ProducerRow, [string]>("SELECT * FROM budget_producers WHERE id=?")
      .get(run.collector_id);
    if (!collector || collector.ended || collector.lease <= Date.now() || !alive(collector.pid))
      throw new SpendCapReached("The owning eval collector is unavailable.");
    return run;
  }
  heartbeat(runId: string) {
    this.transaction(() => {
      this.controller(runId);
      this.active(runId);
      this.database.run("UPDATE budget_runs SET lease=? WHERE id=?", [
        Date.now() + LEASE_MS,
        runId,
      ]);
    });
  }
  private accounting(runId: string) {
    const cases = this.database
      .query<CaseRow, [string]>("SELECT id,allocation,state FROM budget_cases WHERE run_id=?")
      .all(runId);
    const requests = this.database
      .query<RequestRow, [string]>(
        "SELECT id,producer_id,case_id,state,bound,actual,usage FROM budget_requests WHERE run_id=?",
      )
      .all(runId);
    const spent = requests.reduce((sum, row) => sum + (row.actual ?? 0), 0);
    const caseSpent = (id: string) =>
      requests.filter((row) => row.case_id === id).reduce((sum, row) => sum + (row.actual ?? 0), 0);
    const caseHeld = (id: string) =>
      requests
        .filter((row) => row.case_id === id && row.state === "held")
        .reduce((sum, row) => sum + row.bound, 0);
    const used =
      spent +
      cases
        .filter((row) => row.state === "active")
        .reduce((sum, row) => sum + Math.max(0, row.allocation - caseSpent(row.id)), 0) +
      requests
        .filter(
          (row) =>
            row.state === "held" &&
            !cases.some((item) => item.id === row.case_id && item.state === "active"),
        )
        .reduce((sum, row) => sum + row.bound, 0);
    return { cases, requests, spent, used, caseSpent, caseHeld };
  }
  beginCase(runId: string, caseId: string, plan: readonly PlannedCalls[]) {
    this.transaction(() => {
      this.controller(runId);
      const run = this.active(runId),
        state = this.accounting(runId);
      if (state.cases.some((item) => item.state === "active"))
        throw new Error("An eval case is already active.");
      const allocation = plan.reduce((sum, item) => {
        if (!Number.isSafeInteger(item.calls) || item.calls < 0)
          throw new Error("Invalid case call estimate.");
        return sum + this.cost(item.model, item) * item.calls;
      }, 0);
      if (!Number.isSafeInteger(allocation) || state.used + allocation > run.cap)
        throw new SpendCapReached(
          "The next eval case estimate exceeds the remaining model-spend cap.",
        );
      this.database.run("INSERT INTO budget_cases VALUES(?,?,?,'active')", [
        runId,
        caseId,
        allocation,
      ]);
    });
  }
  claim(runId: string, caseId: string, operationNamespace: string) {
    this.transaction(() => {
      this.controller(runId);
      this.active(runId);
      const namespace = z
        .tuple([z.string().min(1), z.string().min(1), z.string().min(1)])
        .parse(JSON.parse(operationNamespace));
      const owner = this.database
        .query<{ owner_id: string; dataset_id: string }, []>(
          "SELECT owner_id,dataset_id FROM budget_owner WHERE id=1",
        )
        .get();
      if (
        JSON.stringify(namespace) !== operationNamespace ||
        !owner ||
        owner.owner_id !== namespace[0] ||
        owner.dataset_id !== namespace[1]
      )
        throw new Error("Conversation belongs to another owner or dataset.");
      if (
        !this.database
          .query("SELECT 1 FROM budget_cases WHERE run_id=? AND id=? AND state='active'")
          .get(runId, caseId)
      )
        throw new Error("Eval case is not active.");
      const previous = this.database
        .query<{ run_id: string; case_id: string }, [string]>(
          "SELECT run_id,case_id FROM budget_claims WHERE namespace=?",
        )
        .get(operationNamespace);
      if (previous && (previous.run_id !== runId || previous.case_id !== caseId))
        throw new Error("Conversation already belongs to another eval case.");
      this.database.run("INSERT OR IGNORE INTO budget_claims VALUES(?,?,?)", [
        operationNamespace,
        runId,
        caseId,
      ]);
    });
  }
  /** Admission fence for an existing invocation, without reserving another paid request. */
  assertScope(scope: EvalBudgetScope) {
    this.transaction(() => {
      this.producer();
      const claim =
        scope.kind === "conversation"
          ? this.database
              .query<{ run_id: string; case_id: string }, [string]>(
                "SELECT run_id,case_id FROM budget_claims WHERE namespace=?",
              )
              .get(scope.operationNamespace)
          : { run_id: scope.runId, case_id: scope.caseId };
      if (!claim) throw new SpendCapReached("This conversation has no approved eval budget.");
      this.active(claim.run_id);
      if (claim.case_id !== undefined) {
        const row = this.database
          .query<{ state: string }, [string, string]>(
            "SELECT state FROM budget_cases WHERE run_id=? AND id=?",
          )
          .get(claim.run_id, claim.case_id);
        if (row?.state !== "active") throw new SpendCapReached("This eval case has ended.");
      }
    });
  }

  /** A Runtime producer may fence only the run already owning its exact claimed namespace. */
  refuseScope(scope: EvalBudgetScope, reason: string) {
    this.transaction(() => {
      const producer = this.producer();
      if (scope.kind !== "conversation" || producer.role !== "runtime") return;
      const claim = this.database
        .query<{ run_id: string }, [string]>("SELECT run_id FROM budget_claims WHERE namespace=?")
        .get(scope.operationNamespace);
      if (claim)
        this.database.run(
          "UPDATE budget_runs SET state='stopped',reason=? WHERE id=? AND state='active'",
          [reason, claim.run_id],
        );
    });
  }

  /** Check the actual SDK maxima and rates against the generation's immutable quote. */
  validateModel(model: {
    provider: string;
    id: string;
    api: string;
    contextWindow: number;
    maxTokens: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      tiers?: readonly {
        inputTokensAbove: number;
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
      }[];
    };
  }) {
    const name = `${model.provider}/${model.id}`;
    const limit = this.limits.find((item) => item.model === name),
      quote = this.quotes[name];
    if (
      !limit ||
      !quote ||
      model.api !== limit.api ||
      model.contextWindow !== limit.inputTokens ||
      model.maxTokens !== limit.outputTokens
    )
      throw new SpendCapReached(`Unsupported SDK model bounds: ${name}.`);
    const rates = [{ inputTokensAbove: 0, ...model.cost }, ...(model.cost.tiers ?? [])];
    for (const rate of rates) {
      if (rate.inputTokensAbove >= limit.inputTokens) continue;
      const quoted =
        quote.longInput && rate.inputTokensAbove >= quote.longInput.inputTokensAbove
          ? quote.longInput
          : quote;
      if (
        ![rate.input, rate.output, rate.cacheRead, rate.cacheWrite].every(
          (value) => Number.isFinite(value) && value >= 0,
        ) ||
        rate.cacheWrite > limit.cacheWriteUsdPerMillion ||
        rate.input > quoted.inputUsdPerMillion ||
        rate.output > quoted.outputUsdPerMillion ||
        rate.cacheRead > (quoted.cachedInputUsdPerMillion ?? quoted.inputUsdPerMillion)
      )
        throw new SpendCapReached(`SDK rates exceed the supported quote: ${name}.`);
    }
    return name;
  }

  reserve(scope: EvalBudgetScope, model: string): EvalBudgetReservation | undefined {
    return this.transaction(() => {
      const producer = this.producer();
      let runId: string, caseId: string | undefined;
      if (scope.kind === "conversation") {
        if (producer.role !== "runtime")
          throw new Error("Only Runtime dispatches conversation model calls.");
        const claim = this.database
          .query<{ run_id: string; case_id: string }, [string]>(
            "SELECT run_id,case_id FROM budget_claims WHERE namespace=?",
          )
          .get(scope.operationNamespace);
        if (!claim) throw new SpendCapReached("This conversation has no approved eval budget.");
        runId = claim.run_id;
        caseId = claim.case_id;
      } else {
        if (producer.role !== "collector") throw new Error("Only the collector dispatches judges.");
        this.controller(scope.runId);
        runId = scope.runId;
        caseId = scope.caseId;
      }
      const run = this.active(runId),
        state = this.accounting(runId);
      const limit = this.limits.find((item) => item.model === model);
      if (!limit) throw new SpendCapReached(`Unsupported bounded eval model: ${model}.`);
      const bound: TokenUsage = {
        inputTokens: limit.inputTokens,
        outputTokens: limit.outputTokens,
      };
      const amount = this.cost(model, bound, true);
      const liveHolds = state.requests.some((request) => {
        if (request.state !== "held") return false;
        const owner = this.database
          .query<ProducerRow, [string]>("SELECT * FROM budget_producers WHERE id=?")
          .get(request.producer_id);
        return owner && !owner.ended && owner.lease > Date.now() && alive(owner.pid);
      });
      if (caseId !== undefined) {
        const target = state.cases.find((item) => item.id === caseId);
        if (!target || target.state !== "active")
          throw new SpendCapReached("This eval case has ended.");
        const needed = state.caseSpent(caseId) + state.caseHeld(caseId) + amount;
        const increase = Math.max(0, needed - target.allocation);
        if (state.used + increase > run.cap) {
          if (state.spent + amount <= run.cap && liveHolds) return undefined;
          throw new SpendCapReached("The next model request exceeds the remaining eval budget.");
        }
        if (increase)
          this.database.run("UPDATE budget_cases SET allocation=? WHERE run_id=? AND id=?", [
            needed,
            runId,
            caseId,
          ]);
      } else if (state.used + amount > run.cap) {
        if (state.spent + amount <= run.cap && liveHolds) return undefined;
        throw new SpendCapReached("The next judge request exceeds the remaining eval budget.");
      }
      const id = randomUUID();
      this.database.run("INSERT INTO budget_requests VALUES(?,?,?,?,?,?,?,'held',NULL,NULL)", [
        id,
        runId,
        caseId ?? null,
        producer.id,
        model,
        amount,
        JSON.stringify(bound),
      ]);
      return { id, model, bound, usd: amount / 1_000_000 };
    });
  }
  settle(id: string, reported?: TokenUsage) {
    this.transaction(() => {
      const row = this.database
        .query<
          {
            run_id: string;
            producer_id: string;
            model: string;
            bound: number;
            bound_usage: string;
            state: string;
            actual: number | null;
            usage: string | null;
          },
          [string]
        >("SELECT * FROM budget_requests WHERE id=?")
        .get(id);
      if (!row || row.producer_id !== this.producer(true).id)
        throw new Error("Eval reservation belongs to another participant.");
      const usage = z
        .object({
          inputTokens: z.number().int().nonnegative().safe(),
          outputTokens: z.number().int().nonnegative().safe(),
          cachedInputTokens: z.number().int().nonnegative().safe().optional(),
        })
        .parse(reported ?? JSON.parse(row.bound_usage));
      const serialized = JSON.stringify(usage),
        actual = reported === undefined ? row.bound : this.cost(row.model, usage);
      if (row.state === "settled") {
        if (row.actual !== actual || row.usage !== serialized)
          throw new Error("Conflicting eval model settlement.");
        return;
      }
      if (row.state !== "held") throw new Error("Eval reservation was not dispatched.");
      this.database.run("UPDATE budget_requests SET state='settled',actual=?,usage=? WHERE id=?", [
        actual,
        serialized,
        id,
      ]);
      const bound = z
        .object({ inputTokens: z.number(), outputTokens: z.number() })
        .parse(JSON.parse(row.bound_usage));
      if (
        actual > row.bound ||
        usage.inputTokens > bound.inputTokens ||
        usage.outputTokens > bound.outputTokens
      )
        this.database.run(
          "UPDATE budget_runs SET state='stopped',reason='Provider usage exceeded its supported bound' WHERE id=?",
          [row.run_id],
        );
    });
  }
  release(id: string) {
    this.transaction(() => {
      const row = this.database
        .query<{ state: string; producer_id: string }, [string]>(
          "SELECT state,producer_id FROM budget_requests WHERE id=?",
        )
        .get(id);
      if (!row || row.producer_id !== this.producer(true).id)
        throw new Error("Eval reservation belongs to another participant.");
      if (row.state === "released") return;
      if (row.state !== "held") throw new Error("A settled eval reservation cannot be released.");
      this.database.run("UPDATE budget_requests SET state='released',actual=0 WHERE id=?", [id]);
    });
  }
  closeCase(runId: string, caseId: string) {
    this.transaction(() => {
      this.controller(runId, true);
      this.database.run("UPDATE budget_cases SET state='closed' WHERE run_id=? AND id=?", [
        runId,
        caseId,
      ]);
    });
  }
  stop(runId: string, reason: string) {
    this.transaction(() => {
      this.controller(runId, true);
      this.database.run(
        "UPDATE budget_runs SET state='stopped',reason=? WHERE id=? AND state='active'",
        [reason, runId],
      );
    });
  }
  finish(runId: string) {
    this.transaction(() => {
      this.controller(runId, true);
      this.database.run("UPDATE budget_cases SET state='closed' WHERE run_id=?", [runId]);
      this.database.run("UPDATE budget_runs SET state='closed' WHERE id=?", [runId]);
    });
  }
  report(runId: string) {
    return this.transaction(() => {
      const run = this.database
        .query<RunRow, [string]>("SELECT * FROM budget_runs WHERE id=?")
        .get(runId);
      if (!run) throw new Error("Unknown eval run.");
      const state = this.accounting(runId);
      return {
        runId,
        capUsd: run.cap / 1_000_000,
        spentUsd: state.spent / 1_000_000,
        heldUsd:
          state.requests
            .filter((row) => row.state === "held")
            .reduce((sum, row) => sum + row.bound, 0) / 1_000_000,
        state: run.state,
        reason: run.reason,
        requests: state.requests.length,
      };
    });
  }
  close() {
    this.database.close();
  }
}

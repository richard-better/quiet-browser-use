/* eslint-disable anti-slop/no-runtime-typeof -- SQL binding conversion is the host I/O boundary. */
import { z } from "zod";
import type { SqlBinding, SqlChanges, SqlDatabase, SqlStatement } from "@quietlabs/sql";

type CloudflareSqlValue = string | number | null | ArrayBuffer | ArrayBufferView;
const resultRowSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null(), z.instanceof(ArrayBuffer)]),
);
const changesSchema = z.object({ changes: z.number().int(), lastInsertRowid: z.number().int() });

/** Structural subset of DurableObjectStorage, avoiding a Workers global dependency. */
export interface CloudflareSqlStorage {
  sql: {
    exec(
      sql: string,
      ...bindings: CloudflareSqlValue[]
    ): Iterable<unknown> & { toArray(): unknown[] };
  };
  transactionSync<Result>(callback: () => Result): Result;
}

function binding(value: SqlBinding): CloudflareSqlValue {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") {
    const number = Number(value);
    if (!Number.isSafeInteger(number))
      throw new RangeError(
        "Cloudflare SQL cannot safely bind an integer outside JavaScript's safe range.",
      );
    return number;
  }
  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array))
    throw new TypeError("Cloudflare SQL requires positional bindings.");
  return value;
}

/** SQLite repositories backed by a Durable Object's synchronous storage transaction. */
export class CloudflareSqlDatabase implements SqlDatabase {
  constructor(private readonly storage: CloudflareSqlStorage) {}

  query<Row = unknown, Params extends SqlBinding | SqlBinding[] = SqlBinding[]>(
    sql: string,
  ): SqlStatement<Row, Params extends any[] ? Params : [Params]> {
    // SAFETY: Query callers own the row contract and validate SQL rows at their repository boundary.
    const row = (cells: z.infer<typeof resultRowSchema>) =>
      Object.fromEntries(
        Object.entries(cells).map(([key, cell]) => [
          key,
          cell instanceof ArrayBuffer ? new Uint8Array(cell) : cell,
        ]),
      ) as Row;
    const all = (...params: SqlBinding[]) =>
      this.storage.sql
        .exec(sql, ...params.map(binding))
        .toArray()
        .map((value) => row(resultRowSchema.parse(value)));
    const storage = this.storage;
    return {
      all,
      *iterate(...params) {
        for (const value of storage.sql.exec(sql, ...params.map(binding)))
          yield row(resultRowSchema.parse(value));
      },
      get: (...params) => all(...params)[0] ?? null,
      run: (...params) => this.run(sql, params),
    };
  }

  prepare<Row = unknown, Params extends SqlBinding | SqlBinding[] = SqlBinding[]>(
    sql: string,
  ): SqlStatement<Row, Params extends any[] ? Params : [Params]> {
    return this.query<Row, Params>(sql);
  }

  run(sql: string, bindings: SqlBinding[] = []): SqlChanges {
    this.storage.sql.exec(sql, ...bindings.map(binding)).toArray();
    const row = this.storage.sql
      .exec("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid")
      .toArray()[0];
    return changesSchema.parse(row);
  }

  exec(sql: string): SqlChanges {
    return this.run(sql);
  }

  transaction<Args extends unknown[], Result>(callback: (...args: Args) => Result) {
    const run = (...args: Args): Result => this.storage.transactionSync(() => callback(...args));
    return Object.assign(run, { immediate: run });
  }
}

/** Values accepted by the synchronous SQLite storage boundary. */
export type SqlValue = string | number | bigint | boolean | null | Uint8Array;
export type SqlBinding = SqlValue | Record<string, SqlValue>;

export interface SqlChanges {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqlStatement<Row, Params extends SqlBinding[]> {
  get(...params: Params): Row | null;
  all(...params: Params): Row[];
  /**
   * Reads rows one at a time, from one statement's snapshot, without collecting them. The
   * statement stays open until the iteration ends, so the caller must not use the database,
   * to read or write, while iterating; on workerd a second statement would interleave with the
   * open cursor.
   */
  iterate(...params: Params): IterableIterator<Row>;
  run(...params: Params): SqlChanges;
}

/**
 * Synchronous SQLite database shared by the local binary and Cloudflare Durable Objects.
 * Implementations must commit callbacks atomically and roll back their writes when a callback
 * throws. Nested transactions must preserve the enclosing transaction's rollback scope.
 * Bun's SQLite Database satisfies this interface without an adapter.
 */
export interface SqlDatabase {
  query<Row = unknown, Params extends SqlBinding | SqlBinding[] = SqlBinding[]>(
    sql: string,
  ): SqlStatement<Row, Params extends any[] ? Params : [Params]>;
  prepare<Row = unknown, Params extends SqlBinding | SqlBinding[] = SqlBinding[]>(
    sql: string,
  ): SqlStatement<Row, Params extends any[] ? Params : [Params]>;
  run(sql: string): SqlChanges;
  run(sql: string, bindings: SqlBinding[]): SqlChanges;
  exec(sql: string): SqlChanges;
  transaction<Args extends unknown[], Result>(
    callback: (...args: Args) => Result,
  ): {
    (...args: Args): Result;
    immediate(...args: Args): Result;
  };
}

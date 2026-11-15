import { Database } from "bun:sqlite";
import { chmodSync, constants, copyFileSync, existsSync, statSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { privateSnapshot } from "./private-snapshot";

function cloneClosedDatabase(error: Error, source: string, target: string) {
  const sideFiles = () =>
    ["-wal", "-shm", "-journal"].some((suffix) => existsSync(source + suffix));
  if (
    !(error instanceof Error && "code" in error && error.code === "SQLITE_CANTOPEN") ||
    existsSync(target) ||
    sideFiles()
  )
    throw error;
  // Closed WAL-mode files cannot initialize side files through a read-only connection.
  const before = statSync(source, { bigint: true });
  copyFileSync(source, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  chmodSync(target, 0o600);
  const after = statSync(source, { bigint: true });
  if (
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs ||
    sideFiles()
  )
    throw new Error("The closed database changed while cloning; retry the read.");
}

/**
 * Consistent copy from a read-only connection. Clone rollback-journal databases under a
 * shared read lock (normal copy off APFS); WAL databases use VACUUM INTO to merge pages
 * atomically without checkpointing the live writer. Copies open read-only without WAL files.
 */
export function snapshotDatabase(source: string, target: string) {
  if (!existsSync(source)) throw new Error(`No database at ${source}.`);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  let database: Database | undefined;
  try {
    database = new Database(source, { readonly: true });
    database.run("PRAGMA busy_timeout = 10000");
    database.run("BEGIN");
    // Pin a shared lock before cloning a rollback-journal database. A WAL database
    // needs SQLite to merge committed pages consistently instead of cloning files separately.
    database.query("SELECT count(*) FROM sqlite_schema").get();
    const mode = database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
    if (mode?.journal_mode === "delete") {
      copyFileSync(source, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      chmodSync(target, 0o600);
    } else {
      database.run("ROLLBACK");
      database.run("VACUUM INTO ?", [target]);
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    cloneClosedDatabase(error, source, target);
  } finally {
    database?.close();
  }
  chmodSync(target, 0o600);
  const snapshot = new Database(target);
  try {
    snapshot.run("PRAGMA journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
}

/** Small vault copies also support closed WAL-mode sources without creating live side files. */
export function privateSQLiteSnapshot(tool: string, source: string) {
  const run = privateSnapshot(tool);
  const path = join(run.path, "database.sqlite");
  try {
    snapshotDatabase(source, path);
    return { path, close: run.close };
  } catch (error) {
    run.close(false);
    throw error;
  }
}

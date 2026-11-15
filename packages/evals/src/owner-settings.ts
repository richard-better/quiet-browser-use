import { privateSQLiteSnapshot } from "@quietlabs/development-support/sqlite-snapshot";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDirectory } from "@quietlabs/dev-session";
import { z } from "zod";

/** Read just the agent setting through SQLite's read-only connection, with no disk copy. */
export async function readOwnerAgentSettings(options: { stateDirectory?: string } = {}) {
  const state = options.stateDirectory ?? resolveStateDirectory();
  const source = join(state, "runtime", "runtime.sqlite");
  const read = (path: string) => {
    const database = new Database(path, {
      readonly: true,
      create: false,
    });
    try {
      const row = z
        .object({ json: z.string() })
        .nullable()
        .parse(database.query("SELECT json FROM capabilities WHERE id = ?").get("settings:agent"));
      if (!row)
        throw new Error(`The owner installation at ${state} has no settings:agent capability.`);
      return z.object({ value: z.record(z.string(), z.unknown()) }).parse(JSON.parse(row.json))
        .value;
    } finally {
      database.close();
    }
  };
  try {
    return read(source);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "SQLITE_CANTOPEN"))
      throw error;
    if (!existsSync(source)) throw error;
    const snapshot = privateSQLiteSnapshot("owner-settings", source);
    let success = false;
    try {
      const settings = read(snapshot.path);
      success = true;
      return settings;
    } finally {
      snapshot.close(success);
    }
  }
}

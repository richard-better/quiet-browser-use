import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOwnerAgentSettings } from "./owner-settings";

for (const wal of [false, true, "live"] as const)
  test(`reads owner settings without changing source files, WAL=${wal}`, async () => {
    const state = await mkdtemp(join(tmpdir(), "owner-settings-test-"));
    let database: Database | undefined;
    try {
      await mkdir(join(state, "runtime"));
      database = new Database(join(state, "runtime", "runtime.sqlite"));
      if (wal) database.exec("PRAGMA journal_mode = WAL");
      database.exec("CREATE TABLE capabilities (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
      const value = { default_model_class: "standard" };
      database
        .query("INSERT INTO capabilities (id, json) VALUES (?, ?)")
        .run(
          "settings:agent",
          JSON.stringify({ id: "settings:agent", kind: "settings", updatedAt: 1, value }),
        );
      if (wal !== "live") database.close();
      if (wal !== "live") await rm(join(state, "runtime/runtime.sqlite-wal"), { force: true });
      if (wal !== "live") await rm(join(state, "runtime/runtime.sqlite-shm"), { force: true });
      const path = join(state, "runtime/runtime.sqlite");
      const before = await readFile(path);
      const files = await readdir(join(state, "runtime"));
      expect(await readOwnerAgentSettings({ stateDirectory: state })).toEqual(value);
      expect(await readFile(path)).toEqual(before);
      expect(await readdir(join(state, "runtime"))).toEqual(files);
    } finally {
      database?.close();
      await rm(state, { recursive: true, force: true });
    }
  });

test("missing owner database preserves the read error without snapshot fallback", async () => {
  const state = await mkdtemp(join(tmpdir(), "missing-owner-settings-"));
  try {
    await expect(readOwnerAgentSettings({ stateDirectory: state })).rejects.toThrow(
      /unable to open database|readonly|Cannot open database/iu,
    );
    expect(await readdir(state)).toEqual([]);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

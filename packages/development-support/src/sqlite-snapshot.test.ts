import { Database } from "bun:sqlite";
import { expect, test } from "./settled-test";
import {
  chmodSync,
  statSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  readdirSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { privateSQLiteSnapshot, snapshotDatabase } from "./sqlite-snapshot";

test("a read-only snapshot produces a writable isolated working copy", () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-permissions-"));
  const source = join(root, "source.sqlite");
  const target = join(root, "working.sqlite");
  try {
    const original = new Database(source);
    original.exec("CREATE TABLE fixture(value); INSERT INTO fixture VALUES ('original')");
    original.close();
    chmodSync(source, 0o444);
    const before = readFileSync(source);
    snapshotDatabase(source, target);
    const copy = new Database(target);
    try {
      copy.exec("INSERT INTO fixture VALUES ('working')");
      expect(copy.query("SELECT COUNT(*) AS n FROM fixture").get()).toEqual({ n: 2 });
    } finally {
      copy.close();
    }
    expect(readFileSync(source)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("private SQLite copies remove successful reads and partial setup failures", () => {
  const tool = `sqlite-fixture-${crypto.randomUUID()}`;
  const root = resolve(import.meta.dir, "../../../.quiet/private-snapshots", tool);
  const sourceRoot = mkdtempSync(join(tmpdir(), "sqlite-source-"));
  const source = join(sourceRoot, "source.sqlite");
  try {
    const db = new Database(source);
    db.exec("CREATE TABLE fixture(value)");
    db.close();
    const snapshot = privateSQLiteSnapshot(tool, source);
    const path = snapshot.path;
    snapshot.close(true);
    expect(existsSync(path)).toBe(false);
    writeFileSync(source, "not a database");
    expect(() => privateSQLiteSnapshot(tool, source)).toThrow();
    expect(readdirSync(root)).toEqual(["registry.lock"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});

test("creates a private parent for a clone of a publicly readable source", () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-private-parent-"));
  try {
    const source = join(root, "source.sqlite");
    const db = new Database(source);
    db.exec("CREATE TABLE fixture(value)");
    db.close();
    chmodSync(source, 0o644);
    const target = join(root, "private", "clone.sqlite");
    snapshotDatabase(source, target);
    expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

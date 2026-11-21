import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alignTables } from "./ledger-table";

const ledger = [
  "# Ledger",
  "",
  "Some text | with a bar.",
  "",
  "| When (UTC)       | Batch   | Runs | Spend   | Running total |",
  "| ---------------- | ------- | ---- | ------- | ------------- |",
  "| 2026-11-21 10:25 | `a`     | 4    | $0.0040 | $0.0040       |",
  "| 2026-11-21 11:30 | `.quiet/evaluations/benchmark/b` | 120 | $3.5000 | $3.5040 |",
  "",
].join("\n");

test("a row appended to a ledger leaves its table as the formatter writes it", async () => {
  const aligned = alignTables(ledger);
  expect(aligned).toContain(
    "| 2026-11-21 11:30 | `.quiet/evaluations/benchmark/b` | 120  | $3.5000 | $3.5040       |",
  );
  expect(aligned.split("\n").slice(0, 4)).toEqual(ledger.split("\n").slice(0, 4));
  const directory = await mkdtemp(join(tmpdir(), "ledger-table-"));
  try {
    const file = join(directory, "ledger.md");
    await writeFile(file, aligned);
    execFileSync("bunx", ["oxfmt", file], { stdio: "ignore" });
    expect(await readFile(file, "utf8")).toBe(aligned);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

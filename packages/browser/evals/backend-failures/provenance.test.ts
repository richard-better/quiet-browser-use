import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createOutput, fingerprint } from "./provenance";
test("exclusive output creation refuses reuse without altering collected data", async () => {
  const parent = await mkdtemp(join(tmpdir(), "backend-output-"));
  const directory = join(parent, "run");
  try {
    await createOutput(directory);
    await writeFile(join(directory, "collection.json"), "original");
    await assert.rejects(createOutput(directory), { code: "EEXIST" });
    assert.equal(await readFile(join(directory, "collection.json"), "utf8"), "original");
    const captured = fingerprint();
    assert.match(captured.sourceRevision, /^[a-f0-9]{40}$/);
    assert.match(captured.promptFixtureHash, /^[a-f0-9]{64}$/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

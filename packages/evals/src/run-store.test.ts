import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRun,
  listRuns,
  readCollectionPass,
  readRunManifest,
  saveCaseJson,
  writeGradePass,
} from "./run-store";

test("stores case outputs and immutable grade passes in a discoverable suite run", async () => {
  const root = await mkdtemp(join(tmpdir(), "quiet-evals-"));
  try {
    const manifest = {
      skillCatalogue: { publication: "published" as const, count: 22, hash: "catalogue-a" },
      suite: "fixture",
      runId: "run-1",
      source: { path: "/checkout", sha: "abc", dirtyDiffHash: "def" },
      models: { agent: "model" },
      plannedCases: ["case-a"],
      attempts: [{ caseId: "case-a", repetition: 1, status: "planned" as const }],
      startedAt: "2026-01-01T00:00:00Z",
    };
    const { directory } = await createRun(manifest, root);
    await saveCaseJson(directory, "case-a", 1, "records.json", JSON.stringify({ entries: [] }));
    await expect(
      saveCaseJson(
        directory,
        "case-a",
        1,
        "records.json",
        JSON.stringify({ entries: ["replacement"] }),
      ),
    ).rejects.toThrow();
    const grade = {
      schemaVersion: 1 as const,
      passId: "grade-1",
      gradedAt: "2026-01-01T00:00:00Z",
      grader: { sourceSha: "abc", rubricHash: "def", config: {} },
      inputHashes: {},
      results: [{ pass: true }],
    };
    await writeGradePass(directory, "grade-1", grade);
    await expect(
      writeGradePass(directory, "grade-1", { ...grade, results: [{ pass: false }] }),
    ).rejects.toThrow();
    expect(await listRuns(root)).toMatchObject([
      { suite: "fixture", runId: "run-1", plannedCases: ["case-a"] },
    ]);
    await expect(readRunManifest(join(directory, "manifest.json"))).resolves.toMatchObject({
      suite: "fixture",
      skillCatalogue: manifest.skillCatalogue,
    });
    await expect(
      createRun(
        {
          suite: "fixture",
          runId: "run-2",
          source: { path: "/checkout", sha: "abc", dirtyDiffHash: "def" },
          models: { agent: "model" },
          plannedCases: ["case-a"],
          attempts: [
            { caseId: "case-a", repetition: 1, status: "planned" },
            { caseId: "case-a", repetition: 1, status: "planned" },
          ],
          startedAt: "2026-01-01T00:00:00Z",
        },
        root,
      ),
    ).rejects.toThrow();
    await saveCaseJson(
      directory,
      "case-a",
      1,
      "collection.json",
      JSON.stringify({
        schemaVersion: 1,
        attempt: { caseId: "case-a", repetition: 1, status: "collected" },
        collectedAt: "2026-01-01T00:00:00Z",
        skillCatalogue: manifest.skillCatalogue,
        inputHashes: { records: "abc" },
        artifacts: { records: "records.json" },
      }),
    );
    await expect(
      readCollectionPass(join(directory, "cases", "case-a-r1", "collection.json")),
    ).resolves.toMatchObject({
      attempt: { caseId: "case-a", repetition: 1 },
      skillCatalogue: manifest.skillCatalogue,
    });
    await expect(
      readCollectionPass(join(directory, "cases", "case-a-r1", "records.json")),
    ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

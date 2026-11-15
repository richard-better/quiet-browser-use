import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executePlan, plan, summarize, regradeManifest } from "./report";

test("ten complete pairs gate comparison and checkout stays diagnostic", () => {
  const entries = plan(["save", "checkout"], 10);
  for (const entry of entries) {
    entry.state = "completed";
    entry.pass = entry.id === "save" ? entry.arm === "with" : entry.arm === "without";
  }
  const report = summarize(entries, true);
  assert.equal(report.missingArms, 0);
  assert.equal(report.primaryComparison?.meanPairedDelta, 1);
  assert.deepEqual(report.perCase[0]?.comparison?.interval95, { low: 1, high: 1 });
  assert.deepEqual(report.perCase[0]?.paired, {
    bothPass: 0,
    withOnly: 10,
    withoutOnly: 0,
    bothFail: 0,
  });
  assert.equal(report.perCase[0]?.withRate, 1);
  assert.equal(report.perCase[0]?.withoutRate, 0);
  assert.equal(report.diagnostic[0]?.comparison?.delta, -1);
  entries[0]!.state = "error";
  assert.equal(summarize(entries, true).primaryComparison, null);
  assert.equal(summarize(entries, true).perCase[0]?.comparison, null);
});

test("a crashed pair withholds the comparison even with ten complete pairs left", () => {
  const entries = plan(["save"], 11);
  for (const entry of entries) {
    if (entry.rep === 10 && entry.arm === "with") {
      entry.state = "crashed";
    } else {
      entry.state = "completed";
      entry.pass = entry.arm === "with";
    }
  }
  const report = summarize(entries, true);
  assert.equal(report.perCase[0]?.completePairs, 10);
  assert.equal(report.perCase[0]?.missingPairs, 1);
  assert.equal(report.perCase[0]?.eligible, false);
  assert.equal(report.perCase[0]?.comparison, null);
  assert.equal(report.primaryComparison, null);
});

test("provider failure and in-flight cap exit leave explicit missing denominators on disk", async () => {
  const directory = mkdtempSync(join(tmpdir(), "backend-report-"));
  try {
    let calls = 0;
    await executePlan({
      directory,
      metadata: { model: "scripted" },
      entries: plan(["save"], 10),
      concurrency: 1,
      judge: async (result) => result,
      run: async () => {
        calls++;
        if (calls === 2) {
          const current = JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
          assert.equal(current.entries[1].state, "running");
          assert.equal(current.summary.missingArms, 19);
          throw new Error("scripted provider failure");
        }
        return { grade: { pass: true }, usage: { totalTokens: 12 } };
      },
    });
    const final = JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
    assert.equal(final.entries[1].state, "crashed");
    assert.equal(final.summary.missingArms, 1);
    assert.equal(final.summary.perCase[0].errors, 1);
    assert.equal(
      JSON.parse(readFileSync(join(directory, "save-0-with.json"), "utf8")).usage.totalTokens,
      12,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one discordant pair has a paired interval including zero", () => {
  const entries = plan(["save"], 10);
  for (const row of entries) {
    row.state = "completed";
    row.pass = row.rep === 0 && row.arm === "with";
  }
  const comparison = summarize(entries, true).perCase[0]!.comparison!;
  assert.equal(comparison.delta, 0.1);
  assert.equal(comparison.interval95.low, 0);
  assert.ok(comparison.interval95.high > 0.1);
});

test("a crashed attempt remains missing and the run cannot be repeated in place", async () => {
  const directory = mkdtempSync(join(tmpdir(), "backend-immutable-"));
  try {
    let calls = 0;
    const options = {
      directory,
      metadata: { model: "scripted" },
      entries: plan(["save"], 1),
      run: async () => {
        calls++;
        throw new Error("exhausted retries");
      },
      judge: async () => ({ grade: { pass: true } }),
    };
    const result = await executePlan(options);
    assert.equal(result.missingArms, 2);
    const before = readFileSync(join(directory, "run.json"), "utf8");
    await assert.rejects(executePlan({ ...options, entries: plan(["save"], 1) }), /fresh --output/);
    assert.equal(calls, 2);
    assert.equal(readFileSync(join(directory, "run.json"), "utf8"), before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("regrading rejects other protocols; ungated reports withhold comparisons", () => {
  assert.throws(() => regradeManifest({ model: "scripted", protocol: 3, entries: [] }), /protocol/);
  const entries = plan(["save"], 10);
  for (const row of entries) {
    row.state = "completed";
    row.pass = true;
  }
  const report = summarize(entries);
  assert.equal(report.completedArms, 20);
  assert.equal(report.perCase[0]?.withRate, 1);
  assert.equal(report.primaryComparison, null);
  assert.equal(report.perCase[0]?.comparison, null);
});

test("regrading preserves crashed source attempts instead of silently rehabilitating them", async () => {
  const directory = mkdtempSync(join(tmpdir(), "backend-crash-"));
  try {
    const entries = plan(["save"], 1);
    entries[0]!.state = "crashed";
    let calls = 0;
    const summary = await executePlan({
      directory,
      metadata: { model: "scripted" },
      entries,
      run: async () => {
        calls++;
        return {};
      },
      judge: async () => ({ grade: { pass: true } }),
    });
    assert.equal(calls, 1);
    assert.equal(summary.missingArms, 1);
    assert.equal(summary.perCase[0]?.completePairs, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

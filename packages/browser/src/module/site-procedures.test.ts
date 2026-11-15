import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SiteProcedures } from "./site-procedures";
import type { BrowserArtifact, BrowserObservation } from "@quietlabs/browser-contract";

test("procedures require verified account completion and revalidate changed pages or expired authentication", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-procedures-"));
  let now = 1000;
  const procedures = new SiteProcedures(directory, () => now);
  const scope = {
    identity: "owner" as const,
    origin: "https://invoices.example.test",
    account: "work",
  };
  const observation: BrowserObservation = {
    id: "observation",
    url: scope.origin,
    title: "Invoices",
    text: "",
    elements: [{ ref: "current", role: "link", name: "September invoice" }],
  };
  const artifact: BrowserArtifact = {
    id: crypto.randomUUID(),
    name: "invoice.csv",
    size: 10,
    provenance: { tab: "tab", origin: scope.origin, account: "work", sha256: "a".repeat(64) },
  };
  try {
    procedures.observe("tab", observation);
    const completed = procedures.prepare("tab", { type: "click", target: "current" }, []);
    procedures.observe("tab", { ...observation, elements: [] });
    completed({ status: "succeeded", artifacts: [artifact] });
    procedures.observe("tab", observation);
    procedures.prepare("tab", { type: "click", target: "current" }, [artifact])({
      status: "succeeded",
      artifacts: [artifact],
    });
    await assert.rejects(
      procedures.record("task", "tab", scope, null, "invoice", artifact),
      /Verify/,
    );
    await assert.rejects(
      procedures.record("task", "tab", scope, "work", "invoice", {
        ...artifact,
        provenance: { ...artifact.provenance!, account: "personal" },
      }),
      /verified account file/,
    );
    const recorded = await procedures.record("task", "tab", scope, "work", "invoice", artifact);
    assert.equal(recorded.state, "recorded");
    const restarted = new SiteProcedures(directory, () => now);
    restarted.observe("repeat", {
      ...observation,
      id: "new",
      elements: [{ ...observation.elements[0]!, ref: "fresh" }],
    });
    assert.equal(
      (await restarted.lookup("repeat", { ...scope, identity: "agent" }, "work", "invoice")).state,
      "unavailable",
    );
    const repeated = await restarted.lookup("repeat", scope, "work", "invoice");
    assert.equal(repeated.state, "ready");
    assert.deepEqual(repeated.steps, [
      { action: "click", role: "link", name: "September invoice" },
    ]);
    assert.equal(
      (await restarted.lookup("repeat", { ...scope, account: "personal" }, "personal", "invoice"))
        .state,
      "unavailable",
    );
    await assert.rejects(restarted.lookup("repeat", scope, null, "invoice"), /Verify/);
    restarted.observe("repeat", {
      ...observation,
      elements: [{ ref: "changed", role: "link", name: "Download September statement" }],
    });
    assert.equal((await restarted.lookup("repeat", scope, "work", "invoice")).state, "revalidate");
    restarted.observe("repeat", observation);
    now += 8 * 24 * 60 * 60_000;
    assert.equal((await restarted.lookup("repeat", scope, "work", "invoice")).state, "revalidate");
    const bytes = await readFile(join(directory, (await readdir(directory))[0]!), "utf8");
    assert.ok(!bytes.includes("current"));
    assert.ok(!bytes.includes("fresh"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("procedure traces omit typed secrets and refuse uncertain completions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-procedure-values-"));
  const procedures = new SiteProcedures(directory);
  const scope = {
    identity: "owner" as const,
    origin: "https://invoices.example.test",
    account: "work",
  };
  const artifact: BrowserArtifact = {
    id: crypto.randomUUID(),
    name: "invoice.csv",
    size: 10,
    provenance: { tab: "tab", origin: scope.origin, account: "work", sha256: "b".repeat(64) },
  };
  try {
    procedures.observe("tab", {
      id: "one",
      url: scope.origin,
      title: "Search",
      text: "",
      elements: [{ ref: "field", role: "textbox", name: "Month" }],
    });
    procedures.prepare(
      "tab",
      { type: "fill", target: "field", text: "never-persist-this-value" },
      [],
    )({ status: "succeeded", artifacts: [artifact] });
    const record = await procedures.record("task", "tab", scope, "work", "invoice", artifact);
    assert.ok(!JSON.stringify(record).includes("never-persist"));
    assert.ok(
      !(await readFile(join(directory, (await readdir(directory))[0]!), "utf8")).includes(
        "never-persist",
      ),
    );
    const uncertainArtifact = { ...artifact, id: crypto.randomUUID() };
    procedures.prepare("tab", { type: "click", target: "field" }, [artifact])({
      status: "uncertain",
      artifacts: [uncertainArtifact],
    });
    await assert.rejects(
      procedures.record("task", "tab", scope, "work", "invoice", uncertainArtifact),
      /successful trace/,
    );
    procedures.forget("tab");
    await assert.rejects(
      procedures.record("task", "tab", scope, "work", "invoice", uncertainArtifact),
      /successful trace/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

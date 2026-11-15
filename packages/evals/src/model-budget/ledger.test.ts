import { expect, spyOn, test } from "@quietlabs/development-support/settled-test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { EvalBudgetLedger } from "./ledger";

const model = "openai-codex/gpt-6.1-sol";
const plan = [{ model, calls: 1, inputTokens: 50_000, outputTokens: 0 }];
const namespace = JSON.stringify(["owner", "dataset", "conversation"]);
const scope = { kind: "conversation" as const, operationNamespace: namespace };
function fixture(cap = 0.8) {
  const directory = mkdtempSync(join(tmpdir(), "eval-model-budget-"));
  const path = join(directory, "budget.sqlite");
  const identity = {
    stateRoot: directory,
    generation: randomUUID(),
    sourceSha: "fixture-source",
    sourceDiff: "fixture-diff",
  };
  const runtime = EvalBudgetLedger.create(path, identity, [
    { model, api: "openai-codex-responses", inputTokens: 100_000, outputTokens: 0 },
  ]);
  runtime.register({ role: "runtime", ownerId: "owner", datasetId: "dataset" });
  const collector = EvalBudgetLedger.open(path, identity);
  collector.register({ role: "collector" });
  const run = collector.bind(cap);
  return {
    directory,
    path,
    identity,
    runtime,
    collector,
    run,
    close() {
      try {
        runtime.endProducer();
      } catch {}
      try {
        collector.endProducer();
      } catch {}
      runtime.close();
      collector.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("case estimates and full provider bounds refuse before any dispatch", () => {
  const f = fixture(0.1);
  try {
    let dispatches = 0;
    expect(() =>
      f.collector.beginCase(f.run, "too-large", [
        { model, calls: 1, inputTokens: 100_000, outputTokens: 0 },
      ]),
    ).toThrow("case estimate");
    f.collector.beginCase(f.run, "small-estimate", [
      { model, calls: 1, inputTokens: 1, outputTokens: 0 },
    ]);
    f.collector.claim(f.run, "small-estimate", namespace);
    expect(() => {
      f.runtime.reserve(scope, model);
      dispatches++;
    }).toThrow("next model request");
    expect(dispatches).toBe(0);
    expect(f.collector.report(f.run)).toMatchObject({ spentUsd: 0, heldUsd: 0, requests: 0 });
  } finally {
    f.close();
  }
});

test("main and judge requests replace case headroom without double charging actual usage", () => {
  const f = fixture();
  try {
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    const main = f.runtime.reserve(scope, model)!;
    const judge = f.collector.reserve({ kind: "judge", runId: f.run, caseId: "case" }, model)!;
    expect(f.collector.report(f.run)).toMatchObject({ spentUsd: 0, heldUsd: 0.4, requests: 2 });
    f.runtime.settle(main.id, { inputTokens: 1000, outputTokens: 0 });
    f.collector.settle(judge.id, { inputTokens: 1000, outputTokens: 0 });
    f.collector.closeCase(f.run, "case");
    expect(f.collector.report(f.run)).toMatchObject({ spentUsd: 0.004, heldUsd: 0, requests: 2 });
    f.collector.beginCase(f.run, "next", plan);
  } finally {
    f.close();
  }
});

test("closed cases retain uncertain spend and their old namespaces cannot enter another run", () => {
  const f = fixture(0.3);
  try {
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    const held = f.runtime.reserve(scope, model)!;
    f.collector.closeCase(f.run, "case");
    expect(() =>
      f.collector.beginCase(f.run, "too-large", [
        { model, calls: 1, inputTokens: 100_000, outputTokens: 0 },
      ]),
    ).toThrow("case estimate");
    expect(() => f.runtime.reserve(scope, model)).toThrow("case has ended");
    f.collector.finish(f.run);
    expect(() => f.collector.bind(0.3)).toThrow("has not settled");
    f.runtime.settle(held.id);
    expect(f.collector.report(f.run)).toMatchObject({ spentUsd: 0.2, heldUsd: 0 });
    const next = f.collector.bind(0.3);
    f.collector.beginCase(next, "new", plan);
    expect(() => f.collector.claim(next, "new", namespace)).toThrow("another eval case");
    expect(() => f.runtime.reserve(scope, model)).toThrow("closed or expired");
  } finally {
    f.close();
  }
});

test("only the original participant settles or releases a request and settlement is once-only", () => {
  const f = fixture();
  try {
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    const held = f.runtime.reserve(scope, model)!;
    expect(() => f.collector.release(held.id)).toThrow("another participant");
    expect(() => f.collector.settle(held.id, { inputTokens: 0, outputTokens: 0 })).toThrow(
      "another participant",
    );
    f.runtime.settle(held.id, { inputTokens: 1000, outputTokens: 0 });
    f.runtime.settle(held.id, { inputTokens: 1000, outputTokens: 0 });
    expect(() => f.runtime.settle(held.id, { inputTokens: 2000, outputTokens: 0 })).toThrow(
      "Conflicting",
    );
    expect(() => f.runtime.release(held.id)).toThrow("cannot be released");
    const unsent = f.runtime.reserve(scope, model)!;
    f.runtime.release(unsent.id);
    f.runtime.release(unsent.id);
    expect(f.collector.report(f.run)).toMatchObject({ spentUsd: 0.002, heldUsd: 0 });
  } finally {
    f.close();
  }
});

test("a fenced collector cannot renew a run or borrow another collector's run", () => {
  const f = fixture();
  let replacement: EvalBudgetLedger | undefined;
  try {
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    f.collector.endProducer();
    expect(() => f.runtime.reserve(scope, model)).toThrow("owning eval collector");
    replacement = EvalBudgetLedger.open(f.path, f.identity);
    replacement.register({ role: "collector" });
    expect(() => f.runtime.reserve(scope, model)).toThrow("owning eval collector");
    expect(() => f.collector.heartbeat(f.run)).toThrow("participant is unavailable");
    expect(() => replacement!.heartbeat(f.run)).toThrow("another collector");
    expect(() => replacement!.beginCase(f.run, "foreign", plan)).toThrow("another collector");
    expect(() => replacement!.finish(f.run)).toThrow("another collector");
    f.collector.stop(f.run, "original collector cleanup");
    f.collector.finish(f.run);
  } finally {
    replacement?.endProducer();
    replacement?.close();
    f.close();
  }
});

test("lease expiry and replaced authority deny new dispatch while preserving original settlement", () => {
  const f = fixture();
  const now = Date.now();
  const clock = spyOn(Date, "now");
  try {
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    const held = f.runtime.reserve(scope, model)!;
    clock.mockReturnValue(now + 60_000);
    expect(() => f.runtime.reserve(scope, model)).toThrow("participant is unavailable");
    expect(() => f.collector.heartbeat(f.run)).toThrow("participant is unavailable");
    f.runtime.settle(held.id, { inputTokens: 1000, outputTokens: 0 });
    expect(f.collector.report(f.run)).toMatchObject({ spentUsd: 0.002, heldUsd: 0 });
    clock.mockRestore();
    renameSync(f.path, join(f.directory, "retained.sqlite"));
    expect(() => f.runtime.reserve(scope, model)).toThrow();
    expect(() => EvalBudgetLedger.open(f.path, f.identity)).toThrow();
  } finally {
    clock.mockRestore();
    f.close();
  }
});

test("another generation cannot adopt a private budget and provider bounds cannot silently overrun", () => {
  const f = fixture();
  try {
    expect(() =>
      EvalBudgetLedger.open(f.path, { ...f.identity, generation: randomUUID() }),
    ).toThrow("another installation generation");
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    expect(() => f.runtime.reserve(scope, "openai-codex/unknown")).toThrow("Unsupported bounded");
    const request = f.runtime.reserve(scope, model)!;
    f.runtime.settle(request.id, { inputTokens: 200_000, outputTokens: 0 });
    expect(f.collector.report(f.run)).toMatchObject({
      state: "stopped",
      reason: "Provider usage exceeded its supported bound",
      spentUsd: 0.4,
    });
    expect(() => f.runtime.reserve(scope, model)).toThrow("exceeded its supported bound");
  } finally {
    f.close();
  }
});

for (const outcome of ["concurrent", "crashed"] as const)
  test(`separate producer ${outcome} keeps the shared allowance conservative`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "eval-budget-process-"));
    const path = join(directory, "budget.sqlite");
    const identity = {
      stateRoot: directory,
      generation: randomUUID(),
      sourceSha: "fixture",
      sourceDiff: "fixture",
    };
    const collector = EvalBudgetLedger.create(path, identity, [
      { model, api: "openai-codex-responses", inputTokens: 100_000, outputTokens: 0 },
    ]);
    collector.register({ role: "collector" });
    const ready = Promise.withResolvers<void>();
    const reserved = Promise.withResolvers<{ kind: string; id?: string }>();
    const closed = Promise.withResolvers<void>();
    const script = join(directory, "producer.ts");
    writeFileSync(
      script,
      `
import {EvalBudgetLedger} from ${JSON.stringify(new URL("./ledger.ts", import.meta.url).pathname)};
const ledger=EvalBudgetLedger.open(${JSON.stringify(path)},${JSON.stringify(identity)});
ledger.register({role:"runtime",ownerId:"owner",datasetId:"dataset"});
process.on("message",message=>{
 if(message.kind==='reserve'){
  const request=ledger.reserve(${JSON.stringify(scope)},${JSON.stringify(model)});
  process.send?.({kind:'reserved',id:request?.id});
 }else if(message.kind==='release'){
  ledger.release(message.id);process.send?.({kind:'released'});
 }else if(message.kind==='close'){
  ledger.endProducer();ledger.close();process.send?.({kind:'closed'});process.disconnect?.();
 }
});
process.send?.({kind:'ready'});
`,
    );
    const child = Bun.spawn([process.execPath, script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ipc(message) {
        const event = z.object({ kind: z.string(), id: z.string().optional() }).parse(message);
        if (event.kind === "ready") ready.resolve();
        if (event.kind === "reserved") reserved.resolve(event);
        if (event.kind === "released") closed.resolve();
      },
    });
    const stopped = child.exited.then(async (code) => {
      throw new Error(`Budget producer exited ${code}: ${await new Response(child.stderr).text()}`);
    });
    let replacement: EvalBudgetLedger | undefined;
    try {
      await Promise.race([ready.promise, stopped]);
      const run = collector.bind(0.3);
      collector.beginCase(run, "case", plan);
      collector.claim(run, "case", namespace);
      child.send({ kind: "reserve" });
      if (outcome === "crashed") {
        const producer = await Promise.race([reserved.promise, stopped]);
        expect(producer.id).toBeString();
        child.kill("SIGKILL");
        await child.exited;
        replacement = EvalBudgetLedger.open(path, identity);
        replacement.register({ role: "runtime", ownerId: "owner", datasetId: "dataset" });
        expect(() =>
          collector.reserve({ kind: "judge", runId: run, caseId: "case" }, model),
        ).toThrow("remaining eval budget");
        expect(() =>
          replacement!.settle(producer.id!, { inputTokens: 0, outputTokens: 0 }),
        ).toThrow("another participant");
        collector.finish(run);
        expect(() => collector.bind(0.3)).toThrow("has not settled");
        expect(collector.report(run)).toMatchObject({ spentUsd: 0, heldUsd: 0.2, requests: 1 });
        return;
      }
      const judge = collector.reserve({ kind: "judge", runId: run, caseId: "case" }, model);
      const producer = await Promise.race([reserved.promise, stopped]);
      expect(Number(!!judge) + Number(!!producer.id)).toBe(1);
      expect(collector.report(run)).toMatchObject({ spentUsd: 0, heldUsd: 0.2, requests: 1 });
      if (judge) collector.release(judge.id);
      else {
        child.send({ kind: "release", id: producer.id });
        await Promise.race([closed.promise, stopped]);
      }
      collector.closeCase(run, "case");
      collector.finish(run);
      expect(collector.report(run)).toMatchObject({ spentUsd: 0, heldUsd: 0 });
      child.send({ kind: "close" });
      expect(await child.exited).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      replacement?.endProducer();
      replacement?.close();
      collector.endProducer();
      collector.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

test("published model limits cannot be changed to obtain a cheaper request reservation", () => {
  const f = fixture();
  try {
    expect(Reflect.set(f.runtime.limits[0]!, "inputTokens", 0)).toBe(false);
    expect(Reflect.set(f.runtime.identity, "generation", randomUUID())).toBe(false);
    f.collector.beginCase(f.run, "case", plan);
    f.collector.claim(f.run, "case", namespace);
    const request = f.runtime.reserve(scope, model)!;
    expect(request.bound.inputTokens).toBe(100_000);
    expect(f.collector.report(f.run)).toMatchObject({ heldUsd: 0.2 });
  } finally {
    f.close();
  }
});

test("a collector cannot establish spend authority by claiming a foreign owner or dataset first", () => {
  const f = fixture();
  try {
    f.collector.beginCase(f.run, "case", plan);
    expect(() =>
      f.collector.claim(f.run, "case", JSON.stringify(["other-owner", "dataset", "new-thread"])),
    ).toThrow("another owner or dataset");
    expect(() =>
      f.collector.claim(f.run, "case", JSON.stringify(["owner", "other-dataset", "new-thread"])),
    ).toThrow("another owner or dataset");
    f.collector.claim(f.run, "case", namespace);
    expect(f.runtime.reserve(scope, model)).toBeDefined();
  } finally {
    f.close();
  }
});

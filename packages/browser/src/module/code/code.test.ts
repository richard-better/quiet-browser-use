import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import { BrowserCode } from "./code";

const receipt: BrowserResult = { status: "succeeded" };

test("isolated browser code composes observations, branches, loops and sequential batches", async () => {
  const runner = new BrowserCode();
  const calls: Array<{ name: string; input: BrowserInput }> = [];
  const result = await runner.run(
    "tab",
    `
    const page = await browser.observe({full: true});
    for (const value of ["Ada", "Grace"]) {
      if (page.status === "succeeded") await browser.batch([{type:"fill",target:"name",text:value}]);
    }
    return [3, 1, 2].sort((a,b) => a-b);
  `,
    async (name, input) => {
      calls.push({ name, input });
      return receipt;
    },
  );
  assert.deepEqual(result, { output: [1, 2, 3] });
  assert.deepEqual(calls, [
    { name: "browser_observe", input: { full: true } },
    { name: "browser_batch", input: { actions: [{ type: "fill", target: "name", text: "Ada" }] } },
    {
      name: "browser_batch",
      input: { actions: [{ type: "fill", target: "name", text: "Grace" }] },
    },
  ]);
});

test("an observation's text and controls are on the observe result itself", async () => {
  const runner = new BrowserCode();
  const observed: BrowserResult = {
    status: "succeeded",
    observation: {
      id: "o1",
      url: "https://example.com/",
      title: "Example",
      text: '- heading "Example Domain" [ref=e3]',
      elements: [{ ref: "e3", role: "heading", name: "Example Domain" }],
    },
  };
  const result = await runner.run(
    "tab",
    `const o = await browser.observe({ search: "Example" });
    return { text: o.text, refs: o.elements.map((e) => e.ref), same: o.text === o.observation.text };`,
    async () => observed,
  );
  assert.deepEqual(result, {
    output: { text: '- heading "Example Domain" [ref=e3]', refs: ["e3"], same: true },
  });
});

test("JSON state persists by scope, local bindings reset, and disposal clears it", async () => {
  const runner = new BrowserCode();
  assert.deepEqual(
    await runner.run("a", "state.count = 2; const local = 7; return state;", async () => receipt),
    { output: { count: 2 } },
  );
  assert.deepEqual(
    await runner.run(
      "a",
      "state.count++; return [state.count, typeof local];",
      async () => receipt,
    ),
    { output: [3, "undefined"] },
  );
  assert.deepEqual(await runner.run("b", "return state;", async () => receipt), { output: {} });
  await runner.dispose("a");
  assert.deepEqual(await runner.run("a", "return state;", async () => receipt), { output: {} });
});

test("guest cannot access host globals or import modules", async () => {
  const runner = new BrowserCode();
  assert.deepEqual(
    await runner.run(
      "a",
      "return [typeof process, typeof require, typeof fetch, typeof WebSocket, typeof Bun, typeof __browserCall];",
      async () => receipt,
    ),
    { output: Array(6).fill("undefined") },
  );
  assert.ok(
    (await runner.run("a", 'return await import("node:fs");', async () => receipt)).message,
  );
});

test("CPU loops, syntax errors and excessive JSON are bounded and leave runner reusable", async () => {
  // Small enough that the endless loop is cut off quickly, large enough that a busy machine's
  // scheduling does not interrupt the trivial run that proves the runner is reusable.
  const runner = new BrowserCode({ cpuMs: 200, valueBytes: 1024 });
  assert.ok((await runner.run("a", "while (true) {}", async () => receipt)).message);
  assert.ok((await runner.run("a", "return );", async () => receipt)).message);
  assert.match(
    (await runner.run("a", 'return "x".repeat(3000);', async () => receipt)).message ?? "",
    /is more than \d+ KB of JSON/,
  );
  assert.deepEqual(await runner.run("a", "return 42;", async () => receipt), { output: 42 });
});

test("host failure halts execution even when guest catches it", async () => {
  const runner = new BrowserCode();
  let count = 0;
  const result = await runner.run(
    "a",
    `try { await browser.act({type:"reload"}); } catch {} await browser.observe();`,
    async () => {
      count++;
      throw new Error("Lost acknowledgement");
    },
  );
  assert.match(result.message ?? "", /Lost acknowledgement/);
  assert.equal(count, 1);
});

test("concurrent guest operations are rejected without dispatching subsequent effects", async () => {
  const runner = new BrowserCode();
  let calls = 0;
  const result = await runner.run(
    "a",
    'await Promise.all([browser.observe(), browser.act({type:"reload"})]);',
    async () => {
      calls++;
      return receipt;
    },
  );
  assert.match(result.message ?? "", /sequentially/);
  assert.ok(calls <= 1);
});

test("guest error and cancellation drain already-dispatched effects before releasing scope", async () => {
  const runner = new BrowserCode();
  const controller = new AbortController();
  let start = () => {};
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let settled = false;
  const running = runner
    .run(
      "a",
      'await browser.act({type:"reload"}); return 1;',
      async () => {
        start();
        await blocked;
        return receipt;
      },
      { signal: controller.signal },
    )
    .then((result) => {
      settled = true;
      return result;
    });
  await started;
  controller.abort();
  const disposal = runner.dispose("a");
  await Promise.resolve();
  assert.equal(settled, false);
  assert.match(
    (await runner.run("a", "return 2;", async () => receipt)).message ?? "",
    /already running/,
  );
  release();
  assert.match((await running).message ?? "", /canceled/);
  await disposal;
  assert.deepEqual(await runner.run("a", "return state;", async () => receipt), { output: {} });
});

test("an unawaited operation settles before the run reports its outcome", async () => {
  const runner = new BrowserCode();
  const calls: string[] = [];
  const result = await runner.run(
    "a",
    'state.done = true; browser.act({type:"reload"}); return 7;',
    async (name) => {
      calls.push(name);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return receipt;
    },
  );
  assert.deepEqual(result, { output: 7 });
  assert.deepEqual(calls, ["browser_act"]);
  assert.deepEqual(await runner.run("a", "return state;", async () => receipt), {
    output: { done: true },
  });
  const failed = await runner.run("b", 'browser.act({type:"reload"}); return 7;', async () => {
    throw new Error("Lost acknowledgement");
  });
  assert.match(failed.message ?? "", /Lost acknowledgement/);
});

test("unawaited operations cannot continue issuing commands after guest completion", async () => {
  const runner = new BrowserCode();
  const calls: string[] = [];
  const result = await runner.run(
    "a",
    'browser.observe().then(() => page.getByText("Next").click()); return 7;',
    async (name) => {
      calls.push(name);
      return receipt;
    },
  );
  assert.match(
    result.message ?? "",
    /called click\(\) after it returned, so the call was not made\. Await every browser call/,
  );
  assert.deepEqual(calls, ["browser_observe"]);
});

test("page.url() returns the tab's current URL synchronously between browser calls", async () => {
  const runner = new BrowserCode();
  let current = "https://example.test/list";
  const result = await runner.run(
    "a",
    `
    await browser.act({ type: "click", target: "Lrg8:e247" });
    await page.waitForTimeout(1000);
    const o = await browser.observe({ page: 0 });
    return { url: page.url(), text: o.text };
  `,
    async (name) => {
      if (name === "browser_act") current = "https://example.test/detail";
      if (name === "browser_observe")
        return {
          status: "succeeded",
          observation: { id: "v", url: current, title: "", text: "Detail", elements: [] },
        };
      return { status: "succeeded", code: { output: null, calls: [] } };
    },
    { url: () => current },
  );
  assert.deepEqual(result, { output: { url: "https://example.test/detail", text: "Detail" } });
});

test("source, state and memory limits fail without retaining partial state", async () => {
  const runner = new BrowserCode({
    sourceBytes: 200,
    valueBytes: 128,
    memoryBytes: 2 * 1024 * 1024,
  });
  let calls = 0;
  const execute = async () => {
    calls++;
    return receipt;
  };
  assert.match((await runner.run("a", " ".repeat(201), execute)).message ?? "", /source limit/);
  assert.match(
    (await runner.run("a", 'state.value = "x".repeat(150);', execute)).message ?? "",
    /state is more than 0 KB of JSON/,
  );
  // A whole observation returned from code is the usual way past the limit; the message says
  // what to return instead.
  assert.match(
    (await runner.run("a", 'return {text: "x".repeat(150)};', execute)).message ?? "",
    /return value is more than 0 KB of JSON\. Return only the fields the task needs/,
  );
  assert.match(
    (await runner.run("a", 'return {text: "x".repeat(300)};', execute)).message ?? "",
    /return value with its state is more than 0 KB of JSON/,
  );
  assert.ok(
    (await runner.run("a", 'state.partial = true; return "x".repeat(20_000_000);', execute))
      .message,
  );
  assert.deepEqual(await runner.run("a", "return state;", execute), { output: {} });
  assert.equal(calls, 0);
});

test("already canceled code cannot dispatch host effects", async () => {
  const runner = new BrowserCode();
  let calls = 0;
  const result = await runner.run(
    "a",
    "await browser.observe();",
    async () => {
      calls++;
      return receipt;
    },
    { signal: AbortSignal.abort() },
  );
  assert.ok(result.message);
  assert.equal(calls, 0);
});

test("large screenshot bytes stay in the outer receipt while guest code receives metadata", async () => {
  const runner = new BrowserCode();
  const screenshot = {
    id: "screenshot-1",
    mimeType: "image/jpeg" as const,
    data: "AAAA".repeat(400_000),
    width: 1200,
    height: 800,
  };
  const original: BrowserResult = {
    status: "succeeded",
    observation: {
      id: "view-1",
      url: "https://example.test",
      title: "Screenshot",
      text: "Visible content",
      elements: [],
      screenshot,
    },
  };
  const result = await runner.run(
    "a",
    "const view = await browser.observe({screenshot:true}); return view.observation.screenshot;",
    async () => original,
  );
  assert.deepEqual(result, { output: { ...screenshot, data: "" } });
  assert.equal(original.observation!.screenshot!.data.length, 1_600_000);
  assert.equal(original.observation!.screenshot, screenshot);
});

test("facade preserves regex and nested locator filters across the sandbox boundary", async () => {
  const runner = new BrowserCode();
  const calls: BrowserInput[] = [];
  const result = await runner.run(
    "a",
    `
    const button = page.getByRole('button', {name:/choose/i});
    return await page.locator('li').filter({hasText:/blue/i,hasNotText:'sold',has:button}).last().getAttribute('data-id');
  `,
    async (_name, input) => {
      calls.push(input);
      return { status: "succeeded", code: { output: "blue-2", calls: [] } };
    },
  );
  assert.deepEqual(result, { output: "blue-2" });
  assert.deepEqual(calls, [
    {
      method: "getAttribute",
      name: "data-id",
      selectors: [
        { kind: "selector", selector: "li" },
        {
          kind: "filter",
          hasText: { source: "blue", flags: "i" },
          hasNotText: "sold",
          has: [{ kind: "role", role: "button", name: { source: "choose", flags: "i" } }],
        },
        { kind: "nth", index: -1 },
      ],
    },
  ]);
  const invalid = await runner.run(
    "a",
    `return page.locator('li').filter({has:{}});`,
    async () => receipt,
  );
  assert.match(invalid.message ?? "", /filter.has requires a locator/);
});

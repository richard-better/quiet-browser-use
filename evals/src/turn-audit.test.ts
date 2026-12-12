import { expect, test } from "bun:test";
import type { BrowserAgentEvent } from "@quietlabs/browser-actions/agent";
import { auditTurns, breakdown } from "./turn-audit";

const task = {
  website: "https://shop.test/",
  confirmed_task: "Find the price of the blue kettle.",
};
const model: BrowserAgentEvent = {
  type: "model",
  ms: 900,
  usage: { input: 1, cached: 0, output: 1 },
  stopReason: "toolUse",
};
const menu: BrowserAgentEvent = {
  type: "tool",
  tool: "page_run",
  input: { code: "await page.click('k1:e1');" },
  output: '- link "Blue kettle" [ref=k1:e2]',
  url: task.website,
  ok: true,
  ms: 1500,
};
const detail = { ...menu, input: { code: 'await page.click("k1:e2")' } };

test("count the intervening model time only, excluding tool latency and earlier turns", () => {
  const counts = auditTurns(task, [model, menu, model, detail]);
  expect(counts).toMatchObject({
    singleClicks: 2,
    thenClick: 1,
    unique: 1,
    literal: 1,
    literalModelMs: 900,
  });
  expect(
    auditTurns({ ...task, confirmed_task: "Find the price." }, [menu, model, detail]).literal,
  ).toBe(0);
});

test("exclude ambiguous nested labels, failures, same-turn calls, and origin changes", () => {
  const nested = { ...menu, output: '- link [ref=k1:e2]:\n  - heading "Blue kettle" [ref=k1:e3]' };
  for (const events of [
    [nested, model, detail],
    [menu, detail],
    [menu, model, { ...detail, ok: false }],
    [{ ...menu, url: "https://other.test/" }, model, detail],
  ]) {
    expect(auditTurns(task, events).unique).toBe(0);
  }
});

test("failed scripts and lookups have separate timing and never execute trace code", () => {
  const lookup = { ...menu, input: { code: 'return await page.find(["Price"])' } };
  const failed = {
    ...menu,
    ok: false,
    input: { code: 'await page.path("k1:e1","Missing"); throw new Error()' },
  };
  expect(auditTurns(task, [model, menu, model, lookup, model, failed])).toMatchObject({
    programs: 3,
    paths: 1,
    modelCalls: 3,
    modelMs: 2700,
    thenFind: 1,
    lookups: 1,
    lookupModelMs: 900,
    failedPrograms: 1,
    failedProgramModelMs: 900,
  });
});

test("associate an inspection refusal with a failed trailing scroll, never a preceding click", () => {
  const read = {
    ...menu,
    input: { code: "return await page.read(0)" },
    output: "- generic [ref=k1:e1]:",
  };
  const failed = {
    ...menu,
    ok: false,
    output: "Failed: An uncertain action requires a fresh observation.",
  };
  const act = { type: "span", operation: "browser_act", status: "error", ms: 5000 } as const;
  const observe = { ...act, operation: "browser_observe", status: "ok", ms: 20 };
  const result = breakdown([model, observe, act, read, model, failed, model, act, observe, read]);
  expect(result.firstPartScroll).toEqual({ count: 1, ms: 5000, followedByRefusal: 1 });
  expect(result.groups["failure / inspection required"]?.count).toBe(1);
  expect(result.groups["lookup / inspection recovery"]?.modelMs).toBe(900);
  expect(result.groups["lookup / initial"]?.count).toBe(1);
});

test("separate empty searches from pagination and failed target resolution", () => {
  const miss = {
    ...menu,
    input: { code: 'await page.click("k1:e1"); return await page.find("Title")' },
    output: 'No line matches "Title".',
  };
  const read = { ...menu, input: { code: "return await page.read()" } };
  const later = { ...menu, input: { code: "return await page.read(2)" } };
  const ambiguous = { ...menu, ok: false, output: 'Failed: 2 elements match "Title"' };
  const { groups } = breakdown([miss, read, later, ambiguous, read]);
  expect(Object.keys(groups)).toEqual([
    "lookup / read after miss",
    "lookup / pagination",
    "failure / ambiguous label",
    "lookup / other recovery",
  ]);
});

import { expect, test } from "bun:test";
import { summarizeBrowserInfra, type BrowserCall } from "./infra";

const call = (text: string, isError = true): BrowserCall => ({
  tool: "page_navigate",
  isError,
  text,
});
const interrupted = call(
  "Browser connection was interrupted (the browser did not answer within 45 seconds).",
  false,
);

test("mostly interrupted or timed out browser calls are infrastructure", () => {
  const summary = summarizeBrowserInfra([
    interrupted,
    call("<harness> [error] The operation timed out. </harness>"),
    call("<harness> [error] Browser step did not complete. </harness>"),
    call("Browser run is unavailable"),
    call("Flight results: EUR 120", false),
  ]);
  expect(summary).toMatchObject({ infra: true, calls: 5, failed: 4 });
});

test("a few timeouts among working calls are the agent's run", () => {
  const ok = Array.from({ length: 6 }, () => call("results", false));
  expect(summarizeBrowserInfra([interrupted, interrupted, interrupted, ...ok]).infra).toBe(false);
});

test("an agent's own failures are not infrastructure", () => {
  const summary = summarizeBrowserInfra(
    Array.from({ length: 5 }, () => call("Element not found: #submit")),
  );
  expect(summary).toMatchObject({ infra: false, failed: 0 });
});

test("one or two failures never count when nothing else ran", () => {
  expect(summarizeBrowserInfra([interrupted]).infra).toBe(false);
  expect(summarizeBrowserInfra([]).infra).toBe(false);
});

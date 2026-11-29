import { test } from "bun:test";
import assert from "node:assert/strict";
import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import type { ModelMessage } from "ai";
import { browserToolSet, keepNewestScreenshots } from "./tool-journey";
import type { JourneyTrace } from "./prompt";

function harness(results: BrowserResult[] = [{ status: "succeeded", tabs: [] }]) {
  const dispatched: { name: string; input: BrowserInput }[] = [];
  const trace: JourneyTrace[] = [];
  const { tools, endTurn } = browserToolSet({
    trace,
    identities: ["temporary"],
    browser: {
      async execute(name, input) {
        dispatched.push({ name, input });
        return results[Math.min(dispatched.length - 1, results.length - 1)]!;
      },
    },
  });
  /** One tool call, as the model's own call reaches it; returns what the model is sent. */
  const call = async (name: string, input: BrowserInput) => {
    const tool = tools[name];
    if (!tool?.execute || !tool.toModelOutput) throw new Error(`No such tool: ${name}`);
    const output: unknown = await tool.execute(input, {
      toolCallId: name,
      messages: [],
      context: undefined,
    });
    return await tool.toModelOutput({ toolCallId: name, input, output });
  };
  return { call, endTurn, dispatched, trace };
}

test("a model tool call reaches the browser under its real tool name", async () => {
  const { call, dispatched, trace } = harness();
  await call("browser_manage", { operation: "tabs" });
  assert.deepEqual(dispatched, [{ name: "browser_tabs", input: {} }]);
  assert.equal(trace[0]!.tool, "browser_manage");
  assert.equal(trace[0]!.result.status, "succeeded");
});

test("a malformed call is refused as a recoverable tool error, never dispatched", async () => {
  const { call, dispatched, trace } = harness();
  await call("browser_manage", { operation: "handoff" });
  assert.deepEqual(dispatched, []);
  assert.equal(trace[0]!.result.status, "failed");
  assert.match(trace[0]!.result.message!, /Invalid browser tool input/u);
});

test("a later call in a turn that opened a tab is refused until the next turn", async () => {
  const { call, endTurn, dispatched, trace } = harness([{ status: "succeeded", tab: "tab-1" }]);
  await call("browser_manage", { operation: "open", url: "http://127.0.0.1/" });
  await call("browser_observe", { tab: "tab-1" });
  assert.deepEqual(
    dispatched.map((entry) => entry.name),
    ["browser_open"],
  );
  assert.match(trace[1]!.result.message!, /Observe current state before continuing/u);
  endTurn();
  await call("browser_observe", { tab: "tab-1" });
  assert.deepEqual(
    dispatched.map((entry) => entry.name),
    ["browser_open", "browser_observe"],
  );
});

test("an uncertain result stops the rest of the turn as well", async () => {
  const { call, dispatched, trace } = harness([
    { status: "uncertain", tab: "tab-1", message: "not verified" },
  ]);
  await call("browser_observe", { tab: "tab-1" });
  await call("browser_observe", { tab: "tab-1" });
  assert.equal(dispatched.length, 1);
  assert.equal(trace[1]!.result.status, "failed");
});

const shot = (id: string, data: string) => ({
  status: "succeeded" as const,
  tab: "tab-1",
  observation: {
    id: `observation-${id}`,
    url: "http://127.0.0.1/",
    title: "canvas",
    text: "- heading",
    elements: [],
    screenshot: { id, mimeType: "image/jpeg" as const, data, width: 1280, height: 720 },
  },
});

test("a screenshot reaches the model as an image beside the result, never inside its text", async () => {
  const { call } = harness([shot("shot-1", "/9j/4AAQSkZJRg==")]);
  const output = await call("browser_observe", { tab: "tab-1", screenshot: true });
  assert.equal(output.type, "content");
  if (output.type !== "content") return;
  const [text, image] = output.value;
  assert.deepEqual(image, {
    type: "file",
    mediaType: "image/jpeg",
    data: { type: "data", data: "/9j/4AAQSkZJRg==" },
  });
  assert.equal(text?.type, "text");
  if (text?.type !== "text") return;
  assert.match(text.text, /"id":"shot-1"/u);
  assert.equal(text.text.includes("/9j/4AAQSkZJRg=="), false);
});

test("a result without image data stays plain JSON", async () => {
  const { call } = harness([shot("shot-1", "")]);
  const output = await call("browser_run", { tab: "tab-1", code: "return 1;" });
  assert.equal(output.type, "json");
});

test("only the newest two screenshots stay in the request", async () => {
  const { call } = harness([shot("a", "AAAA"), shot("b", "BBBB"), shot("c", "CCCC")]);
  const messages: ModelMessage[] = [{ role: "user", content: "Click the green rectangle." }];
  for (const id of ["a", "b", "c"])
    messages.push({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName: "browser_observe",
          output: await call("browser_observe", { tab: "tab-1", screenshot: true }),
        },
      ],
    });
  const parts = keepNewestScreenshots(messages).flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "content"
            ? part.output.value.map((item) =>
                item.type === "file" && item.data.type === "data"
                  ? item.data.data
                  : item.type === "text" && item.text.startsWith("[Screenshot")
                    ? "left out"
                    : "result",
              )
            : [],
        )
      : [],
  );
  assert.deepEqual(parts, ["result", "left out", "result", "BBBB", "result", "CCCC"]);
});

test("navigation text in extracted data does not stop Quiet's next call", async () => {
  const { call, dispatched } = harness();
  await call("browser_run", { tab: "tab-1", code: 'return "navigate the menu";' });
  await call("browser_observe", { tab: "tab-1" });
  assert.equal(dispatched.length, 2);
});

test("page.goto stops Quiet's later calls in the same turn", async () => {
  const { call, dispatched } = harness();
  await call("browser_run", { tab: "tab-1", code: 'await page.goto("https://example.com");' });
  await call("browser_observe", { tab: "tab-1" });
  assert.equal(dispatched.length, 1);
});

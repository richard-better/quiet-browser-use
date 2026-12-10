import assert from "node:assert/strict";
import { test } from "node:test";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { hedgedStream } from "./hedge";

const model = {
  id: "m",
  name: "M",
  api: "openai-responses",
  provider: "test",
  baseUrl: "http://model.invalid",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 1000,
  maxTokens: 100,
} as Model<Api>;

const reply = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: Date.now(),
});

/** A backend whose nth call answers `texts[n]` after `delays[n]` ms, and that records aborts. */
function backend(delays: number[]) {
  const aborted: number[] = [];
  let calls = 0;
  const streamFn: StreamFn = (_model, _context, options) => {
    const call = calls++;
    const stream = createAssistantMessageEventStream();
    const message = reply(`answer ${call}`);
    stream.push({ type: "start", partial: message });
    const timer = setTimeout(
      () => stream.push({ type: "done", reason: "stop", message }),
      delays[call],
    );
    options?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      aborted.push(call);
      stream.push({
        type: "error",
        reason: "aborted",
        error: { ...message, stopReason: "aborted", errorMessage: "aborted" },
      });
    });
    return stream;
  };
  return { streamFn, aborted, calls: () => calls };
}

const textOf = (message: AssistantMessage) =>
  message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

test("a call that answers in time is sent once", async () => {
  const fake = backend([10]);
  const kept: string[] = [];
  const stream = hedgedStream(fake.streamFn, { afterMs: 100, onHedge: (copy) => kept.push(copy) })(
    model,
    normalizeContext({ messages: [] }),
  );
  const result = await (await stream).result();
  assert.equal(textOf(result), "answer 0");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fake.calls(), 1);
  assert.deepEqual(kept, []);
});

test("a late call is sent again and the copy that answers first is kept", async () => {
  const fake = backend([1_000, 20]);
  const kept: string[] = [];
  const started = performance.now();
  const stream = hedgedStream(fake.streamFn, { afterMs: 50, onHedge: (copy) => kept.push(copy) })(
    model,
    normalizeContext({ messages: [] }),
  );
  const events: string[] = [];
  for await (const event of await stream) events.push(event.type);
  const result = await (await stream).result();
  assert.equal(textOf(result), "answer 1");
  assert.ok(performance.now() - started < 500);
  // The slower copy is left to finish, so its usage is reported, not cancelled.
  assert.deepEqual(fake.aborted, []);
  assert.deepEqual(kept, ["second"]);
  assert.deepEqual(events, ["start", "done"]);
});

test("the first copy is kept when it answers before the second", async () => {
  const fake = backend([80, 1_000]);
  const stream = hedgedStream(fake.streamFn, { afterMs: 50 })(
    model,
    normalizeContext({ messages: [] }),
  );
  assert.equal(textOf(await (await stream).result()), "answer 0");
  assert.deepEqual(fake.aborted, []);
});

test("the caller's abort ends the call", async () => {
  const fake = backend([1_000, 1_000]);
  const controller = new AbortController();
  const stream = hedgedStream(fake.streamFn, { afterMs: 50 })(
    model,
    normalizeContext({ messages: [] }),
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 80);
  const result = await (await stream).result();
  assert.equal(result.stopReason, "aborted");
  assert.equal(fake.calls(), 2);
  assert.deepEqual(fake.aborted.sort(), [0, 1]);
});

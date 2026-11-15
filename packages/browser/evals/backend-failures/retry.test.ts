import assert from "node:assert/strict";
import { test } from "node:test";
import { APICallError } from "ai";
import { retryModelCall } from "./retry";
const failure = (statusCode: number, retryAfter?: string) =>
  new APICallError({
    message: "scripted HTTP failure",
    url: "https://model.invalid",
    requestBodyValues: {},
    statusCode,
    responseHeaders: retryAfter ? { "retry-after": retryAfter } : {},
  });
test("scripted transport honors Retry-After seconds/date and bounds retry attempts", async () => {
  let time = Date.parse("2026-11-06T17:00:00Z"),
    calls = 0;
  const waits: number[] = [];
  const result = await retryModelCall(
    async () => {
      calls++;
      if (calls === 1) throw failure(429, "13");
      if (calls === 2) throw failure(503, new Date(time + 7000).toUTCString());
      return "ok";
    },
    {
      now: () => time,
      sleep: async (ms) => {
        waits.push(ms);
        time += ms;
      },
    },
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [13000, 7000]);
  calls = 0;
  await assert.rejects(
    retryModelCall(
      async () => {
        calls++;
        throw failure(500);
      },
      { sleep: async () => {} },
    ),
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    retryModelCall(
      async () => {
        calls++;
        throw failure(429, "300");
      },
      {
        sleep: async () => {
          assert.fail("must not retry early");
        },
      },
    ),
  );
  assert.equal(calls, 1);
  await assert.rejects(
    retryModelCall(
      async () => {
        throw failure(401);
      },
      {
        sleep: async () => {
          assert.fail("must not retry credentials failure");
        },
      },
    ),
  );
});

test("AI SDK model wrapper retries the same generation without an outer retry loop", async () => {
  const { MockLanguageModelV4 } = await import("ai/test");
  const { generateText } = await import("ai");
  const { resilientModel } = await import("./retry");
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      if (++calls === 1) throw failure(429, "0");
      return {
        content: [{ type: "text", text: "Recovered" }],
        finishReason: { unified: "stop", raw: "stop" },
        warnings: [],
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      };
    },
  });
  const result = await generateText({
    model: resilientModel(model),
    prompt: "Scripted generation",
    maxRetries: 0,
  });
  assert.equal(result.text, "Recovered");
  assert.equal(calls, 2);
});

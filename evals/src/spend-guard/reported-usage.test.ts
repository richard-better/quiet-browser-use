import { expect, test } from "bun:test";
import { reportedUsageOf } from "./paid-requests";
import { decidePaidRun } from "./estimate";
import { costOf, priceOf } from "./prices";

const events = (...data: unknown[]) =>
  data.map((item) => `data: ${JSON.stringify(item)}`).join("\n");

test("cached input is read from each provider's usage, counted once in the input", () => {
  // Codex and OpenAI Responses: cached input is part of input_tokens.
  expect(
    reportedUsageOf(
      events({
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 92_723,
            input_tokens_details: { cached_tokens: 92_160 },
            output_tokens: 92,
          },
        },
      }),
    ),
  ).toEqual({ inputTokens: 92_723, outputTokens: 92, cachedInputTokens: 92_160 });
  // Anthropic: input_tokens leaves out cache reads and writes, which arrive beside it.
  expect(
    reportedUsageOf(
      events(
        {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 40,
              cache_read_input_tokens: 9_000,
              cache_creation_input_tokens: 500,
              output_tokens: 1,
            },
          },
        },
        { type: "message_delta", usage: { output_tokens: 300 } },
      ),
    ),
  ).toEqual({ inputTokens: 9_540, outputTokens: 300, cachedInputTokens: 9_000 });
  expect(
    reportedUsageOf(
      JSON.stringify({
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 600 },
        },
      }),
    ),
  ).toEqual({ inputTokens: 1_000, outputTokens: 10, cachedInputTokens: 600 });
  expect(
    reportedUsageOf(
      JSON.stringify({
        usageMetadata: {
          promptTokenCount: 2_000,
          candidatesTokenCount: 5,
          cachedContentTokenCount: 1_500,
        },
      }),
    ),
  ).toEqual({ inputTokens: 2_000, outputTokens: 5, cachedInputTokens: 1_500 });
});

test("a cached Codex call costs what the provider charges, not the full input rate", () => {
  const usage = reportedUsageOf(
    events({
      type: "response.completed",
      response: {
        usage: {
          input_tokens: 92_723,
          input_tokens_details: { cached_tokens: 92_160 },
          output_tokens: 92,
        },
      },
    }),
  )!;
  // The recorded production call: $0.10 with the cache, against $0.93 at the full input rate.
  const price = priceOf("gpt-6-astra");
  if (!price) throw new Error("gpt-6-astra has no price.");
  expect(costOf(price, usage)).toBeCloseTo(0.1024, 3);
});

test("an estimate prices the cached input a plan declares at the cache rate", () => {
  const decision = decidePaidRun(
    "Replay",
    [
      {
        model: "gpt-6-astra",
        calls: 10,
        inputTokens: 96_000,
        cachedInputTokens: 92_000,
        outputTokens: 1_500,
      },
    ],
    5,
  );
  expect(decision.message).toContain(
    "10 calls x ~96,000 input (~92,000 cached) / ~1,500 output tokens: about $2.07",
  );
});

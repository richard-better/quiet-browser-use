import { expect, test } from "bun:test";
import { costOf, priceOf } from "./index";

test("a call pays its model's long-input rates only past the threshold, and cache reads at their rate", () => {
  const luna = priceOf("openai-codex/gpt-6-luna")!;
  const cost = (inputTokens: number, cachedInputTokens = 0) =>
    costOf(luna, { inputTokens, cachedInputTokens, outputTokens: 1_000_000 });
  expect(cost(272_000)).toBeCloseTo(0.0272 + 0.5);
  expect(cost(272_001)).toBeCloseTo(0.0544002 + 0.75);
  expect(cost(200_000, 100_000)).toBeCloseTo(0.01 + 0.001 + 0.5);
});

import { expect, test } from "bun:test";
import { costOf, meteredModel, priceOf } from "./index";

test("a call pays its model's long-input rates only past the threshold, and cache reads at their rate", () => {
  const luna = priceOf("openai-codex/gpt-6-luna")!;
  const cost = (inputTokens: number, cachedInputTokens = 0) =>
    costOf(luna, { inputTokens, cachedInputTokens, outputTokens: 1_000_000 });
  expect(cost(272_000)).toBeCloseTo(0.0272 + 0.5);
  expect(cost(272_001)).toBeCloseTo(0.0544002 + 0.75);
  expect(cost(200_000, 100_000)).toBeCloseTo(0.01 + 0.001 + 0.5);
});

test("priority processing costs twice the list price, long input included", () => {
  const usage = { inputTokens: 300_000, cachedInputTokens: 100_000, outputTokens: 1_000 };
  const listed = costOf(priceOf("gpt-6.1-terra")!, usage);
  expect(costOf(priceOf(meteredModel("gpt-6.1-terra", "priority"))!, usage)).toBeCloseTo(
    2 * listed,
  );
  expect(meteredModel("gpt-6.1-terra", null)).toBe("gpt-6.1-terra");
});

test("gpt-6.2-sol's ultrafast tier, which no source prices, is metered above priority", () => {
  const usage = { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 };
  const cost = (tier: string | null) => costOf(priceOf(meteredModel("gpt-6.2-sol", tier))!, usage);
  expect(cost("ultrafast")).toBeCloseTo(4 * cost(null));
  expect(priceOf(meteredModel("gpt-6.2-sol", "ultrafast"))!.uncertain).toBe(true);
  expect(meteredModel("gpt-6.2-sol", "flex")).toBe("gpt-6.2-sol");
});

test("Gemini Live counts audio as a subset of output and discounts cached text", () => {
  expect(
    costOf(priceOf("gemini-live-1")!, {
      inputTokens: 110,
      cachedInputTokens: 10,
      outputTokens: 20,
      audioOutputTokens: 5,
    }),
  ).toBeCloseTo((100 * 0.75 + 10 * 0.0375 + 15 * 4.5 + 5 * 12) / 1e6, 12);
});

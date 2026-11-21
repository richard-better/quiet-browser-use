import { expect, test } from "bun:test";
import { costOf, priceOf } from "./prices";
import { SpendMeter } from "./meter";

test("a meter splits its spend by each model's provider", async () => {
  const meter = new SpendMeter(10);
  const usage = { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 };
  for (const model of ["glm-5.3-flash", "gpt-6-luna", "glm-5.3-flash"]) {
    const reservation = await meter.reserve(model, { inputTokens: 20_000, outputTokens: 2_000 });
    meter.settle(reservation!, usage, usage);
  }
  const glm = costOf(priceOf("glm-5.3-flash")!, usage);
  const luna = costOf(priceOf("gpt-6-luna")!, usage);
  expect(meter.spentOn("opencode")).toBeCloseTo(2 * glm, 12);
  expect(meter.spentOn("openai")).toBeCloseTo(luna, 12);
  expect(meter.spentOn("anthropic")).toBe(0);
  expect(meter.spent).toBeCloseTo(2 * glm + luna, 12);
});

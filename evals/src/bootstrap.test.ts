import { expect, test } from "bun:test";
import { bootstrapCI } from "./bootstrap";

test("the interval brackets the mean and repeats for the same values", () => {
  const values = [1, 1, 1, 0, 1, 1, 0, 1, 1, 1];
  const interval = bootstrapCI(values);
  expect(interval.low).toBeLessThanOrEqual(0.8);
  expect(interval.high).toBeGreaterThanOrEqual(0.8);
  expect(interval.low).toBeGreaterThan(0.4);
  expect(bootstrapCI(values)).toEqual(interval);
});

test("values that never vary have no spread, and no values are refused", () => {
  expect(bootstrapCI([1, 1, 1])).toEqual({ low: 1, high: 1 });
  expect(() => bootstrapCI([])).toThrow("Cannot bootstrap an empty comparison.");
});

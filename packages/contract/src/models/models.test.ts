import { expect, test } from "bun:test";
import { DEFAULT_GOOGLE_MODEL, defaultModel } from "./models";

test.each([
  [{ google: true }, DEFAULT_GOOGLE_MODEL],
  [{ google: false }, undefined],
])("defaultModel(%j) resolves to %s", (config, expected) => {
  expect(defaultModel(config)).toBe(expected);
});

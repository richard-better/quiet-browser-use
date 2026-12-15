import { expect, test } from "bun:test";
import { browserVariablesSchema } from "./variables";

test("a variable's value has at least 4 characters and its origins are bare origins", () => {
  expect(browserVariablesSchema.safeParse({ code: { value: "4821" } }).success).toBe(true);
  expect(browserVariablesSchema.safeParse({ pin: { value: "123" } }).success).toBe(false);
  expect(
    browserVariablesSchema.safeParse({
      phone: { value: "+36 30 555 0142", origins: ["https://example.com"] },
    }).success,
  ).toBe(true);
  expect(
    browserVariablesSchema.safeParse({
      phone: { value: "+36 30 555 0142", origins: ["https://example.com/account"] },
    }).success,
  ).toBe(false);
  expect(browserVariablesSchema.safeParse({ "my phone": { value: "+36 30" } }).success).toBe(false);
});

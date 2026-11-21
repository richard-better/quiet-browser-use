import { expect, test } from "bun:test";
import { dotenvValue } from "./opencode-key";

test("a dotenv value is read by its exact name, unquoted, and nothing else is", () => {
  const text = [
    "# a comment",
    "OPENCODE_GO_KEY_OLD=old",
    'export OPENCODE_GO_KEY="sk-new"',
    "OTHER=x",
  ].join("\n");
  expect(dotenvValue(text, "OPENCODE_GO_KEY")).toBe("sk-new");
  expect(dotenvValue("OPENCODE_GO_KEY=plain\r\n", "OPENCODE_GO_KEY")).toBe("plain");
  expect(dotenvValue("OTHER=x", "OPENCODE_GO_KEY")).toBeUndefined();
});

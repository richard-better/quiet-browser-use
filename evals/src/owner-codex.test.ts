import { expect, test } from "bun:test";
import { parseCodexOAuth } from "./owner-codex";

test("a sign-in keeps its access token, account id and expiry", () => {
  expect(
    parseCodexOAuth(
      JSON.stringify({ access: "token", accountId: "account", expires: 5, refresh: "kept-out" }),
    ),
  ).toEqual({ access: "token", accountId: "account", expires: 5 });
});

test("a malformed sign-in is refused without quoting it", () => {
  for (const raw of ['{"access":"secret-value-1",', '{"access":"secret-value-1"}']) {
    let message = "";
    try {
      parseCodexOAuth(raw);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toStartWith("The Codex sign-in is not");
    expect(message).not.toContain("secret-value-1");
  }
});

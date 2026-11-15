import assert from "node:assert/strict";
import { test } from "node:test";
import { browserErrorKind } from "./timing";
import { BrowserFailure, BrowserTimeout } from "./task";

test("a browser error is labelled by its cause, never by its message", () => {
  const timeout = new Error("Timeout 30000ms exceeded at https://private.example/page");
  timeout.name = "TimeoutError";
  assert.equal(browserErrorKind(timeout), "timeout");
  assert.equal(
    browserErrorKind(
      new Error("browser.newContext: Target page, context or browser has been closed"),
    ),
    "browser_disconnected",
  );
  assert.equal(
    browserErrorKind(new Error("The DevTools connection closed before its response.")),
    "browser_disconnected",
  );
  assert.equal(browserErrorKind(new Error("connect ECONNREFUSED 127.0.0.1:9222")), "unreachable");
  assert.equal(browserErrorKind(new BrowserFailure("Task browser is closed.")), "rejected");
  assert.equal(
    browserErrorKind(new BrowserTimeout("The new document is still loading.")),
    "timeout",
  );
  assert.equal(browserErrorKind(new Error("private fixture failure")), "unexpected");
  assert.equal(browserErrorKind("not an error"), "unexpected");
});

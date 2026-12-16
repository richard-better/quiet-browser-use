import assert from "node:assert/strict";
import { test } from "node:test";
import { detachedBeforeInput, elementGone } from "./actionability";

test("an element gone before scrolling it into view got no input", () => {
  assert.equal(detachedBeforeInput(new Error("Element is not attached to the DOM")), true);
  assert.equal(
    detachedBeforeInput(
      new Error(
        "elementHandle.click: Protocol error (DOM.scrollIntoViewIfNeeded): Could not find object with given id",
      ),
    ),
    true,
  );
  assert.equal(detachedBeforeInput(new Error("Timeout 5000ms exceeded.")), false);
});

test("an element whose object the browser no longer has is gone", () => {
  assert.equal(
    elementGone(
      new Error(
        "elementHandle.click: Protocol error (DOM.scrollIntoViewIfNeeded): Could not find object with given id",
      ),
    ),
    true,
  );
});

test("a lost handle during a state check is distinct from an interrupted click", () => {
  const message = "Target page, context or browser has been closed";
  assert.equal(elementGone(new Error("waitForElementState: " + message)), true);
  assert.equal(elementGone(new Error("click: " + message)), false);
});

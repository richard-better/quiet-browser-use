import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActResult, BatchStep } from "../actions";
import { searchSubmission, searchRetry, searchReport } from "./search-results";

const home = "https://library.example";
const query: BatchStep = {
  action: { type: "type", ref: "", text: "music", submit: false },
  named: { name: "Topic" },
};
const search: BatchStep = {
  action: { type: "click", ref: "" },
  named: { role: "button", name: "Find" },
};
const error = `- status [ref=k1:e1]: No listings
- alert [ref=k1:e2]: Network error
- button "Try again" [ref=k1:e3]`;
const results = `- searchbox "Topic" [ref=k1:e4]: music
- textbox "Email" [ref=k1:e5]: hidden@example.com
- heading "18 listings" [ref=k1:e6]`;
function page(full: string, url = home + "/catalog"): ActResult {
  return { ok: true, snapshot: { url, full, text: full, title: "Library", tabs: [] } };
}

test("recovery requires a typed query and a mandatory search action", () => {
  assert.equal(searchSubmission([query, search], ["Topic"]), true);
  assert.equal(searchSubmission([search], []), false);
  assert.equal(
    searchSubmission([query, { ...search, named: { name: "Submit" } }], ["Topic"]),
    false,
  );
  assert.equal(
    searchSubmission([query, { ...search, named: { name: "Find", optional: true } }], ["Topic"]),
    false,
  );
});
test("only recover from an empty search error with one available same-origin button", () => {
  assert.equal(searchRetry(home, page(error)), "k1:e3");
  for (const entry of [
    page(error, "https://other.example"),
    page(error.replace("Network error", "No books")),
    page(error.replace("No listings", "Order pending")),
    page(error.replace("button", "link")),
    page(error.replace("- button", '- link "Other section" [ref=k1:e7]\n- button')),
    page(error.replace("Try again", "Retry payment")),
    page(error.replace("Network error", "No listings were found")),
    page(error.replace("[ref=k1:e2]", "[ref=k1:e2] [offscreen]")),
    page(error.replace("[ref=k1:e3]", "[ref=k1:e3] [disabled]")),
    page(error + '\n- button "Retry" [ref=k1:e8]'),
    page(error + "\n" + results),
    { ...page(error), ok: false },
    { ...page(error), ended: "owner takeover" },
  ])
    assert.equal(searchRetry(home, entry), undefined);
});

test("only propose visible result counts with fields used in the query", () => {
  const task = "Finish once the catalog listings appear.";
  const proposed = searchReport(task, page(results), ["Topic"]);
  assert.deepEqual(proposed?.evidenceRefs, ["k1:e6", "k1:e4"]);
  assert.equal(proposed?.answer, "18 listings · Topic music");
  assert.equal(searchReport("Find the most recent book.", page(results), ["Topic"]), undefined);
  assert.equal(searchReport(task, page(error), ["Topic"]), undefined);
  assert.equal(searchReport(task, page(results), ["Author"]), undefined);
  assert.equal(
    searchReport(task, page(results.replace("18 listings", "0 listings")), ["Topic"]),
    undefined,
  );
  assert.equal(searchReport(task, page(results + " [offscreen]"), ["Topic"]), undefined);
});

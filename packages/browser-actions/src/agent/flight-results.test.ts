import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActResult, BatchStep } from "../actions";
import { flightResultsRetry, flightResultsReport } from "./flight-results";

const home = "https://www.google.com/travel/flights";
const search: BatchStep = {
  action: { type: "click", ref: "" },
  named: { role: "button", name: "Search" },
};
const error = `- generic [ref=k1:e1]: No results returned.
- paragraph [ref=k1:e2]: Oops, something went wrong.
- button "Reload" [ref=k1:e3]`;
const results = `- combobox "Where from?" [ref=k1:e4]: Madrid
- combobox "Where to?" [ref=k1:e5]: Lisbon
- textbox "Departure" [ref=k1:e6]: Mon, May 10
- button "Flight details. Leaves Madrid at noon" [ref=k1:e7]`;
function page(full: string, url = home + "/search?tfs=abc"): ActResult {
  return { ok: true, snapshot: { url, full, text: full, title: "Flights", tabs: [] } };
}

test("only retry a failed Google Flights results panel with one unambiguous Reload", () => {
  assert.equal(flightResultsRetry(home + "?hl=en", search, page(error)), "k1:e3");
  for (const entry of [
    page(error, "https://other.example/travel/flights/search?tfs=x"),
    page(error, home + "/booking?tfs=x"),
    page(error.replace("Oops", "Sorry")),
    page(error + '\n- button "Reload" [ref=k1:e8]'),
    page(error + "\n" + results),
    { ...page(error), ok: false },
    { ...page(error), ended: "owner takeover" },
  ])
    assert.equal(flightResultsRetry(home, search, entry), undefined);
  assert.equal(flightResultsRetry(home, undefined, page(error)), undefined);
  assert.equal(flightResultsRetry(home + "/booking", search, page(error)), undefined);
});

test("only propose a finish for visible listings with route, date and a result row", () => {
  const task = "Stop when matching flights are visible.";
  assert.deepEqual(flightResultsReport(task, page(results))?.evidenceRefs, [
    "k1:e4",
    "k1:e5",
    "k1:e6",
    "k1:e7",
  ]);
  assert.equal(flightResultsReport("Find the cheapest flight.", page(results)), undefined);
  assert.equal(flightResultsReport(task, page(error)), undefined);
  assert.equal(flightResultsReport(task, page(results.replace("Departure", "Return"))), undefined);
  assert.equal(
    flightResultsReport(task, page(results.replace("Flight details.", "Other."))),
    undefined,
  );
});

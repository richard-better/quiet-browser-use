import { test } from "node:test";
import assert from "node:assert/strict";
import { averageChoice, knockoutGroups, lead, relabelReversed, restoreChoice } from "./voting";

test("knockout groups hold at most twenty, as even as they can be, in page order", () => {
  const items = Array.from({ length: 45 }, (_, index) => index);
  const groups = knockoutGroups(items);
  assert.deepEqual(
    groups.map((group) => group.length),
    [15, 15, 15],
  );
  assert.deepEqual(groups.flat(), items);
  assert.equal(knockoutGroups(items.slice(0, 20)).length, 1);
});

test("the lead is the gap to the runner-up, and a lone or unscored choice leads by all of it", () => {
  assert.equal(lead({ choice: "a", probabilities: { a: 0.5, b: 0.3, c: 0.2 } }), 0.2);
  assert.equal(lead({ choice: "a" }), 1);
  assert.equal(lead(undefined), 1);
});

test("a reversed re-ask relabels every option, numbers included, and reads back to the originals", () => {
  const reversed = relabelReversed({ "1": "Home", "2": "Search", "10": "Buy" });
  assert.deepEqual(Object.keys(reversed), ["#10", "#2", "#1"]);
  assert.deepEqual(
    restoreChoice({ choice: "#2", probabilities: { "#10": 0.1, "#2": 0.6, "#1": 0.3 } }),
    { choice: "2", probabilities: { "10": 0.1, "2": 0.6, "1": 0.3 } },
  );
});

test("averaging two readings can change the choice", () => {
  const averaged = averageChoice([
    { choice: "CLICK", probabilities: { CLICK: 0.5, READ_MORE: 0.4 } },
    { choice: "READ_MORE", probabilities: { CLICK: 0.2, READ_MORE: 0.7 } },
  ]);
  assert.equal(averaged.choice, "READ_MORE");
  assert.ok(Math.abs(averaged.probabilities!.READ_MORE! - 0.55) < 1e-9);
});

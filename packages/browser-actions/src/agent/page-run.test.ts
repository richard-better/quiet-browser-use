import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFields } from "./page-run";

test("field extraction groups exact evidence, retaining adjacent cells and missing fields", () => {
  const text =
    '- main [ref=k1:e1]:\n  - generic [ref=k1:e2]: Price 24 EUR\n---\n- row [ref=k1:e3]:\n  - cell "Weight" [ref=k1:e4]\n  - cell "2 kg" [ref=k1:e5]';
  assert.deepEqual(JSON.parse(extractFields(["price", "Weight", "Rating"], text)), {
    fields: [
      { term: "price", matches: [{ text: "Price 24 EUR", ref: "k1:e2", block: 0 }] },
      { term: "Weight", matches: [{ text: "Weight", ref: "k1:e4", block: 1 }] },
      { term: "Rating", matches: [] },
    ],
    context: { 1: text.split("\n---\n")[1] },
  });
  assert.equal(extractFields(["Price"], "No line matches Price."), "No line matches Price.");
});

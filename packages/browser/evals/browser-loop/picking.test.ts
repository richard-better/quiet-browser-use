import { test } from "node:test";
import assert from "node:assert/strict";
import { goalCandidates, pageCandidates, rank } from "./picking";

test("a page's lines become candidates with their role prefix and state removed", () => {
  const candidates = pageCandidates([
    "heading level=1: Invoices\ncell: September\ncell: €42.00\ntextbox: Reference value=REF-710",
  ]);
  assert.ok(candidates.includes("Invoices"));
  assert.ok(candidates.includes("€42.00"));
  assert.ok(candidates.includes("Reference"));
  // The value a control holds is a candidate of its own, not only part of its line.
  assert.ok(candidates.includes("REF-710"));
});

test("a distinctive word inside a sentence is offered on its own", () => {
  const candidates = pageCandidates(["Receipt: DONE-910. Recorded submissions: 1."]);
  assert.ok(candidates.includes("DONE-910"));
  // The whole line stays a candidate too, with its outer punctuation trimmed.
  assert.ok(candidates.includes("Receipt: DONE-910. Recorded submissions: 1"));
  assert.ok(!candidates.includes("Recorded"));
});

test("a multi-word answer survives as its own line", () => {
  const candidates = pageCandidates(["heading level=2: Artichoke Spinach Lasagna"]);
  assert.ok(candidates.includes("Artichoke Spinach Lasagna"));
});

test("the goal's own quoted and distinctive spans are the values a field can be filled with", () => {
  const candidates = goalCandidates(
    'Register the project. Project code: REF-710. Type "Ada Lovelace".',
  );
  assert.deepEqual(candidates, ["Ada Lovelace", "REF-710"]);
});

test("ranking keeps the candidates a goal's own words point at", () => {
  const candidates = [
    "Introduction and unrelated policy history.",
    "Cancel within 21 days. Reference REF-710.",
    "Sign up for the newsletter",
  ];
  // "the" and "and" are dropped: in a corpus of one-line candidates every term is rare, so
  // filler would otherwise weigh as much as the word the goal is actually about.
  const ranked = rank(candidates, "Find the cancellation window and reference code", 2);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0], "Cancel within 21 days. Reference REF-710.");
  // Nothing to choose between when everything already fits.
  assert.deepEqual(rank(candidates, "anything", 5), candidates);
});

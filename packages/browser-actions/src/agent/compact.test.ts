import assert from "node:assert/strict";
import { test } from "node:test";
import { SNAPSHOT_MARKER } from "../page";
import { compactObservation, leanObservation } from "./compact";

test("compact observations retain page identity, relevant rows, warnings, state and part navigation", () => {
  const head = "Done.\nPage: Trains <https://train.test/>" + SNAPSHOT_MARKER;
  const body = Array.from({ length: 350 }, (_, i) => `  - link "Other ${i}" [ref=k1:e${i}]`).join(
    "\n",
  );
  const text =
    head +
    body +
    '\n- checkbox "Express" [checked] [ref=k1:e400]\n- row "Oslo" [ref=k1:e401]\n  - cell "42 EUR" [ref=k1:e402]\n- alert "Delayed"\n[Part 2 available]';
  const result = compactObservation(text, "Find the fare to Oslo");
  assert.ok(result.startsWith(head));
  assert.match(result, /Compact view/u);
  assert.match(
    result,
    /Express.*checked.*e400[\s\S]*Oslo.*e401[\s\S]*42 EUR.*e402[\s\S]*Delayed[\s\S]*Part 2/u,
  );
  assert.ok(result.length < text.length / 2);
  assert.equal(compactObservation(body, "Oslo"), body);
  assert.equal(compactObservation(head + "Short", "Oslo"), head + "Short");
});

test("lean observations retain names, states, evidence, grouping and addresses without ranking", () => {
  const head = "Done.\nPage: Prices" + SNAPSHOT_MARKER;
  const lines = [
    "- row [ref=k1:e1]:",
    '    - checkbox "Express" [checked] [ref=k1:e3]',
    "    - generic [ref=k1:e4]: 24 EUR",
    "    - /url: https://shop.test/price",
    "    - generic [active] [ref=k1:e5]",
  ];
  const body = lines.join("\n").repeat(60);
  assert.equal(
    leanObservation(head + "  - generic [ref=k1:e2]:\n" + body),
    head + body.replaceAll("\n    ", "\n  "),
  );
  assert.equal(leanObservation(body), body);
  const empty = head + "- generic [ref=k1:e2]";
  assert.equal(leanObservation(empty), empty);
});

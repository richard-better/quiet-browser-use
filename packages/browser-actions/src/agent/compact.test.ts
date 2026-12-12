import assert from "node:assert/strict";
import { test } from "node:test";
import { SNAPSHOT_MARKER } from "../page";
import { compactObservation } from "./compact";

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

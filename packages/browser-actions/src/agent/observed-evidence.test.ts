import assert from "node:assert/strict";
import { test } from "node:test";
import { observedEvidence } from "./observed-evidence";

test("quotes selected controls and the numbered row behind an answer across navigation", () => {
  const url = "https://shop.test/results";
  const raw = `- option "Newest" [selected] [ref=k1:e1]
- checkbox "Sale" [checked]
- checkbox "Stock"
- row:
  - cell "1"
  - cell "Blue kettle" [ref=k1:e2]
- row:
  - cell "2"
  - cell "Green kettle"`;
  assert.deepEqual(
    observedEvidence(
      [
        { url, raw, snapshot: true },
        { url: url + "/detail", raw: "- heading", snapshot: true },
      ],
      "First was Blue kettle",
    ),
    [
      { url, quote: '- option "Newest" [selected]' },
      { url, quote: '- checkbox "Sale" [checked]' },
      { url, quote: '- row: - cell "1" - cell "Blue kettle"' },
    ],
  );
});

test("does not revive a cleared selection, infer state from labels, or use search excerpts as snapshots", () => {
  const url = "https://shop.test";
  const old = { url, raw: '- radio "Sale" [checked]', snapshot: true };
  assert.deepEqual(
    observedEvidence(
      [old, { ...old, raw: '- radio "Sale"\n- button "A [checked]"' }, { ...old, snapshot: false }],
      "Sale",
    ),
    [],
  );
});

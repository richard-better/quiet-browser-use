import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaElements } from "@quietlabs/browser-contract";
import { plainText, withoutGlyphs } from "./aria-glyphs";

test("icon-font glyphs leave names, values and text, with the spacing around them", () => {
  const snapshot = [
    "- generic [ref=e1]:",
    '  - button "\uf07a Cart" [ref=e2]',
    '  - button "\uf0c7" [ref=e3]',
    '  - link "Next \ue5cc" [ref=e4] [cursor=pointer]:',
    '    - /url: "/page/2"',
    "  - text: \ue001",
    "  - paragraph [ref=e5]: Price \ue002 $12",
    "  - combobox [ref=e6]:",
    '    - option "\ue001Round trip"',
    "  - 'generic \"Note: \uf05a read\" [ref=e7]'",
  ].join("\n");
  assert.equal(
    withoutGlyphs(snapshot),
    [
      "- generic [ref=e1]:",
      '  - button "Cart" [ref=e2]',
      "  - button [ref=e3]",
      '  - link "Next" [ref=e4] [cursor=pointer]:',
      '    - /url: "/page/2"',
      '  - paragraph [ref=e5]: "Price $12"',
      "  - combobox [ref=e6]:",
      '    - option "Round trip"',
      '  - generic "Note: read" [ref=e7]',
    ].join("\n"),
  );
  assert.deepEqual(
    ariaElements(withoutGlyphs(snapshot)).map(({ ref, name }) => [ref, name]),
    [
      ["e1", "Cart Next Price $12 Note: read"],
      ["e2", "Cart"],
      ["e3", ""],
      ["e4", "Next"],
      ["e5", "Price $12"],
      ["e6", "Round trip"],
      ["e7", "Note: read"],
    ],
  );
});

test("a snapshot without glyphs is left as it is", () => {
  const snapshot = '- button "Save draft" [ref=e1]';
  assert.equal(withoutGlyphs(snapshot), snapshot);
});

test("plain text has every kind of space as a plain one and no glyphs", () => {
  assert.equal(plainText("One\u00a0way\u202f\ue001 tr\u00adip\u200b"), "One way trip");
});

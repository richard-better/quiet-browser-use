import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ariaEffect, lineChanges, partToShow } from "./aria-changes";

const page = (...lines: string[]) => lines.join("\n");

describe("ariaEffect", () => {
  test("the same snapshot is unchanged", () => {
    const text = page("- main [ref=e1]:", '  - button "Sort" [ref=e2]');
    assert.deepEqual(ariaEffect(text, text), { kind: "unchanged" });
  });

  test("a changed line shows under its ancestors, and its old reading as removed", () => {
    const before = page(
      '- link "Skip to content" [ref=e1]',
      "- main [ref=e2]:",
      '  - region "Reviews" [ref=e3]:',
      '    - button "Sort Relevance" [ref=e4]',
      "    - paragraph [ref=e5]: Great TV",
      '- contentinfo [ref=e6]: "Footer"',
    );
    const after = before.replace("Sort Relevance", "Sort Most helpful");
    const effect = ariaEffect(before, after);
    assert.equal(effect.kind, "changed");
    assert.equal(
      effect.changed,
      page(
        "- main [ref=e2]:",
        '  - region "Reviews" [ref=e3]:',
        '    - button "Sort Most helpful" [ref=e4]',
      ),
    );
    assert.deepEqual(effect.removed, ['- button "Sort Relevance"']);
    assert.deepEqual(effect.added, [3]);
  });

  test("an opened listbox shows its options without the untouched page", () => {
    const before = page(
      ...Array.from({ length: 200 }, (_, index) => `- paragraph [ref=p${index}]: Text ${index}`),
      '- combobox "Location" [ref=c1]',
    );
    const after = page(
      ...Array.from({ length: 200 }, (_, index) => `- paragraph [ref=p${index}]: Text ${index}`),
      '- combobox "Location" [expanded] [ref=c1]',
      "- listbox [ref=l1]:",
      '  - option "Arizona" [ref=o1]',
      '  - option "California" [ref=o2]',
    );
    const effect = ariaEffect(before, after);
    assert.equal(
      effect.changed,
      page(
        '- combobox "Location" [expanded] [ref=c1]',
        "- listbox [ref=l1]:",
        '  - option "Arizona" [ref=o1]',
        '  - option "California" [ref=o2]',
      ),
    );
    assert.ok(!effect.changed!.includes("Text 3"));
  });

  test("focus moving to the clicked element is no change", () => {
    const before = page("- main:", '  - button "Go" [ref=e2]');
    assert.deepEqual(ariaEffect(before, before.replace('"Go"', '"Go" [active]')), {
      kind: "unchanged",
    });
  });

  test("a reordered list removes nothing", () => {
    const before = page("- list:", '  - listitem "A"', '  - listitem "B"');
    const after = page("- list:", '  - listitem "B"', '  - listitem "A"');
    const effect = ariaEffect(before, after);
    assert.equal(effect.kind, "changed");
    assert.equal(effect.removed, undefined);
  });

  test("changes past the size limit are counted, not shown", () => {
    const before = page("- main:");
    const after = page(
      "- main:",
      ...Array.from(
        { length: 400 },
        (_, index) => `  - paragraph [ref=n${index}]: A new line ${index}`,
      ),
    );
    const effect = ariaEffect(before, after);
    assert.ok(effect.changed!.length <= 3_000);
    assert.ok(effect.more! > 0);
  });
});

describe("re-renders", () => {
  test("a wrapper that re-indents a list, with refs renumbered, is no change", () => {
    const before = page(
      "- list [ref=e1]:",
      '  - listitem [ref=e2]: "A"',
      '  - listitem [ref=e3]: "B"',
    );
    const after = page(
      "- generic [ref=e9]:",
      "  - list [ref=e10]:",
      '    - listitem [ref=e11]: "A"',
      '    - listitem [ref=e12]: "B"',
    );
    assert.deepEqual(ariaEffect(before, after), { kind: "unchanged" });
  });

  test("bare wrappers are left out of a change's ancestors", () => {
    const before = page(
      '- dialog "Filters" [ref=e1]:',
      "  - generic [ref=e2]:",
      "    - generic [ref=e3]:",
    );
    const after = page(
      '- dialog "Filters" [ref=e1]:',
      "  - generic [ref=e2]:",
      "    - generic [ref=e3]:",
      '      - checkbox "Climate Controlled" [checked] [ref=e4]',
    );
    assert.equal(
      ariaEffect(before, after).changed,
      page(
        '- dialog "Filters" [ref=e1]:',
        '      - checkbox "Climate Controlled" [checked] [ref=e4]',
      ),
    );
  });
});

describe("partToShow", () => {
  const lines = ["a", "b [ref=e2]", "c", "a much longer changed line", "e"];
  test("shows the part where the most changed text is", () => {
    assert.equal(partToShow({ lines, starts: [0, 2], added: [0, 3], target: "e2", last: 0 }), 1);
  });
  test("a page at least half new shows from its first part", () => {
    assert.equal(partToShow({ lines, starts: [0, 2], added: [2, 3, 4], target: "e2", last: 1 }), 0);
  });
  test("with no change, the part with the element acted on, else the last part read", () => {
    assert.equal(partToShow({ lines, starts: [0, 2], target: "e2", last: 1 }), 0);
    assert.equal(partToShow({ lines, starts: [0, 2], last: 1 }), 1);
  });
});

describe("lineChanges", () => {
  test("finds an insertion and a deletion in the middle", () => {
    assert.deepEqual(lineChanges(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"]), {
      added: [1, 4],
      removed: [1],
    });
  });
});

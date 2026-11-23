import { describe, expect, test } from "bun:test";
import { ariaEffect, lineChanges, partToShow } from "./aria-changes";

const page = (...lines: string[]) => lines.join("\n");

describe("ariaEffect", () => {
  test("the same snapshot is unchanged", () => {
    const text = page("- main [ref=e1]:", '  - button "Sort" [ref=e2]');
    expect(ariaEffect(text, text)).toEqual({ kind: "unchanged" });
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
    expect(effect.kind).toBe("changed");
    expect(effect.changed).toBe(
      page(
        "- main [ref=e2]:",
        '  - region "Reviews" [ref=e3]:',
        '    - button "Sort Most helpful" [ref=e4]',
      ),
    );
    expect(effect.removed).toEqual(['- button "Sort Relevance"']);
    expect(effect.added).toEqual([3]);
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
    expect(effect.changed).toBe(
      page(
        '- combobox "Location" [expanded] [ref=c1]',
        "- listbox [ref=l1]:",
        '  - option "Arizona" [ref=o1]',
        '  - option "California" [ref=o2]',
      ),
    );
    expect(effect.changed).not.toContain("Text 3");
  });

  test("focus moving to the clicked element is no change", () => {
    const before = page("- main:", '  - button "Go" [ref=e2]');
    expect(ariaEffect(before, before.replace('"Go"', '"Go" [active]'))).toEqual({
      kind: "unchanged",
    });
  });

  test("a reordered list removes nothing", () => {
    const before = page("- list:", '  - listitem "A"', '  - listitem "B"');
    const after = page("- list:", '  - listitem "B"', '  - listitem "A"');
    const effect = ariaEffect(before, after);
    expect(effect.kind).toBe("changed");
    expect(effect.removed).toBeUndefined();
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
    expect(effect.changed!.length).toBeLessThanOrEqual(3_000);
    expect(effect.more).toBeGreaterThan(0);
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
    expect(ariaEffect(before, after)).toEqual({ kind: "unchanged" });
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
    expect(ariaEffect(before, after).changed).toBe(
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
    expect(partToShow({ lines, starts: [0, 2], added: [0, 3], target: "e2", last: 0 })).toBe(1);
  });
  test("with no change, the part with the element acted on, else the last part read", () => {
    expect(partToShow({ lines, starts: [0, 2], target: "e2", last: 1 })).toBe(0);
    expect(partToShow({ lines, starts: [0, 2], last: 1 })).toBe(1);
  });
});

describe("lineChanges", () => {
  test("finds an insertion and a deletion in the middle", () => {
    expect(lineChanges(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"])).toEqual({
      added: [1, 4],
      removed: [1],
    });
  });
});

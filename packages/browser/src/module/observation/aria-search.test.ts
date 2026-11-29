import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { searchSnapshot } from "./aria-search";

const page = (...lines: string[]) => lines.join("\n");

describe("searchSnapshot", () => {
  test("a match shows in its card, under the ancestors that say where it is", () => {
    const snapshot = page(
      "- generic [ref=e1]:",
      '  - dialog "Choose a plan" [ref=e2]:',
      "    - generic [ref=e3]:",
      '      - region "Plans" [ref=e4]:',
      ...Array.from(
        { length: 40 },
        (_, index) => `        - paragraph [ref=p${index}]: Filler ${index}`,
      ),
      "        - generic [ref=e5]:",
      '          - heading "Pro" [level=3] [ref=e6]',
      "          - paragraph [ref=e7]: $12 a month",
      '          - button "Choose Pro" [ref=e8]',
    );
    assert.equal(
      searchSnapshot(snapshot, "$12"),
      page(
        '  - dialog "Choose a plan" [ref=e2]:',
        '      - region "Plans" [ref=e4]:',
        "        - generic [ref=e5]:",
        '          - heading "Pro" [level=3] [ref=e6]',
        "          - paragraph [ref=e7]: $12 a month",
        '          - button "Choose Pro" [ref=e8]',
      ),
    );
  });

  test("a table row shows with its table's header row", () => {
    const snapshot = page(
      '- table "Invoices" [ref=e1]:',
      "  - row [ref=e2]:",
      '    - columnheader "Month" [ref=e3]',
      '    - columnheader "Total" [ref=e4]',
      ...Array.from({ length: 40 }, (_, index) =>
        page(
          `  - row [ref=r${index}]:`,
          `    - cell "Month ${index}" [ref=m${index}]`,
          `    - cell "€${index}.00" [ref=t${index}]`,
        ),
      ),
    );
    assert.equal(
      searchSnapshot(snapshot, "€31.00"),
      page(
        '- table "Invoices" [ref=e1]:',
        "  - row [ref=e2]:",
        '    - columnheader "Month" [ref=e3]',
        '    - columnheader "Total" [ref=e4]',
        "  - row [ref=r31]:",
        '    - cell "Month 31" [ref=m31]',
        '    - cell "€31.00" [ref=t31]',
      ),
    );
    // The header row itself is a match like any other.
    assert.match(
      searchSnapshot(snapshot, '"Total"'),
      /^- table "Invoices"[^\n]*\n  - row \[ref=e2\]/,
    );
  });

  test("/pattern/flags searches by regular expression, and text without regard to case", () => {
    const snapshot = page(
      "- paragraph [ref=e1]: Subtotal $40",
      "- paragraph [ref=e2]: Shipping $5",
      "- paragraph [ref=e3]: Total $45",
    );
    assert.equal(
      searchSnapshot(snapshot, "/^- paragraph \\[ref=e\\d\\]: (sub)?total/i"),
      page("- paragraph [ref=e1]: Subtotal $40", "---", "- paragraph [ref=e3]: Total $45"),
    );
    assert.equal(searchSnapshot(snapshot, "SHIPPING"), "- paragraph [ref=e2]: Shipping $5");
    assert.equal(searchSnapshot(snapshot, "/^Total/"), "No line matches /^Total/.");
    assert.equal(searchSnapshot(snapshot, "Refund"), 'No line matches "Refund".');
  });
});

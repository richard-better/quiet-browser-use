import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BEHIND_MODAL, modalFirst } from "./aria-modal";

const page = (...lines: string[]) => lines.join("\n");

describe("modalFirst", () => {
  const days = Array.from(
    { length: 40 },
    (_, day) => `    - button "January ${day + 1}, 2027" [ref=e${day + 10}]`,
  );
  const snapshot = page(
    '- heading "Flights" [ref=e1]',
    '- dialog "Departure" [ref=e2] [modal]:',
    "  - grid [ref=e3]:",
    ...days,
    '  - button "Done" [ref=e4]',
    '- button "Search" [ref=e5]',
  );

  test("a modal dialog comes first, and the page behind it is one line", () => {
    const shown = modalFirst(snapshot, new Set(["e2"]));
    assert.equal(shown.split("\n")[0], '- dialog "Departure" [ref=e2] [modal]:');
    assert.ok(shown.includes('button "Done" [ref=e4]'));
    assert.ok(shown.endsWith(BEHIND_MODAL(2)));
    // A covering layer that is not modal keeps the page after it.
    assert.match(modalFirst(snapshot), /heading "Flights"[\s\S]*button "Search"/u);
  });

  test("a dialog longer than a part has its last lines in the first part", () => {
    const part = 1_000;
    const lines = modalFirst(snapshot, new Set(["e2"]), [], part).split("\n");
    const done = lines.indexOf('  - button "Done" [ref=e4]');
    const middle = lines.indexOf("[The dialog's middle:]");
    assert.ok(done > 0 && done < middle, "Done comes before the dialog's middle");
    assert.ok(lines.slice(0, done + 1).join("\n").length < part);
    // Every line is still there, once.
    for (const day of days) assert.equal(lines.filter((line) => line === day).length, 1);
    assert.equal(
      modalFirst(snapshot, new Set(["e2"]), [], 100_000),
      modalFirst(snapshot, new Set(["e2"])),
    );
  });
});

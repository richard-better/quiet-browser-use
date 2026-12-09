import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveNamed } from "./named-target";

// Google Flights' search form with its trip-type menu open, as the browser shows it.
const flights = {
  full: [
    '- combobox "Select your ticket type. Round trip" [expanded] [ref=k1:e10]:',
    "  - listbox [ref=k1:e11]:",
    '    - option "Round trip" [selected] [ref=k1:e12]',
    '    - option "One way" [ref=k1:e13]',
    '    - option "Multi-city" [ref=k1:e14]',
    '- combobox "Where from?" [ref=k1:e20]: Budapest',
    '- combobox "Where to?" [ref=k1:e21]',
    '- textbox "Departure" [ref=k1:e22]',
    '- button "Done. Search for one-way flights, departing on January 20, 2027" [ref=k1:e30]',
    '- button "Done" [aria-hidden] [ref=k1:e31]',
    '- button "Search" [ref=k1:e40]',
    '- button "Search" [offscreen] [ref=k1:e41]',
  ].join("\n"),
};

describe("finding an action's element by name", () => {
  test("finds an option an earlier action revealed", () => {
    assert.deepEqual(resolveNamed(flights, { role: "option", name: "One way" }, false), {
      ref: "k1:e13",
    });
  });

  test("matches a name without regard to case or spacing", () => {
    assert.deepEqual(resolveNamed(flights, { name: "  one   WAY " }, false), { ref: "k1:e13" });
  });

  test("finds a field to type into by its label, whatever its field role", () => {
    assert.deepEqual(resolveNamed(flights, { role: "textbox", name: "Where to?" }, true), {
      ref: "k1:e21",
    });
  });

  test("an action that types looks only at fields", () => {
    const page = { full: '- button "Departure" [ref=k1:e1]\n- textbox "Departure" [ref=k1:e2]' };
    assert.deepEqual(resolveNamed(page, { name: "Departure" }, true), { ref: "k1:e2" });
  });

  test("takes a name the target's name begins as words, skipping hidden copies", () => {
    assert.deepEqual(resolveNamed(flights, { role: "button", name: "Done" }, false), {
      ref: "k1:e30",
    });
  });

  test("does not match the start of a word", () => {
    const result = resolveNamed(flights, { name: "One w" }, false);
    assert.ok("error" in result);
  });

  test("prefers the element on the page to a copy laid out off it", () => {
    assert.deepEqual(resolveNamed(flights, { role: "button", name: "Search" }, false), {
      ref: "k1:e40",
    });
  });

  test("refuses a name several elements share, listing them", () => {
    const page = { full: '- link "Details" [ref=k1:e1]\n- link "Details" [ref=k1:e2]' };
    const result = resolveNamed(page, { name: "Details" }, false);
    assert.ok("error" in result);
    assert.match(result.error, /2 elements match "Details".*k1:e1.*k1:e2/u);
  });

  test("says what is there when nothing matches", () => {
    const result = resolveNamed(flights, { role: "option", name: "way" }, false);
    assert.ok("error" in result);
    assert.match(result.error, /No element matches option "way".*option "One way" \[ref=k1:e13\]/u);
  });

  test("looks among what an action changed too", () => {
    const page = {
      full: '- combobox "Where from?" [ref=k1:e20]',
      effect: {
        kind: "changed" as const,
        changed: '- listbox [ref=k1:e50]:\n  - option "Zürich, Switzerland" [ref=k1:e51]',
      },
    };
    assert.deepEqual(resolveNamed(page, { role: "option", name: "Zürich, Switzerland" }, false), {
      ref: "k1:e51",
    });
  });
});

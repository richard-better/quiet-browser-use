import { describe, expect, test } from "bun:test";
import { ariaElements } from "./aria";

describe("aria snapshot elements", () => {
  test("input values can be direct child text without inheriting placeholder or suggestion text", () => {
    const snapshot = [
      '- textbox "Mailing ZIP" [ref=e1]:',
      "  - /placeholder: 5-Digit ZIP Code",
      '  - text: "77449"',
      '- textbox "Mailing date" [ref=e2]:',
      "  - text: 9/27/2026",
      '- textbox "Destination ZIP" [ref=e3]:',
      "  - /placeholder: 5-Digit ZIP Code",
      '- textbox "Breed" [ref=e4]:',
      "  - list:",
      "    - listitem:",
      "      - text: Afghan Hound",
    ].join("\n");
    expect(ariaElements(snapshot).map((element) => element.value)).toEqual([
      "77449",
      "9/27/2026",
      undefined,
      undefined,
    ]);
  });

  test("every ref with its role, name, value, states and options", () => {
    const snapshot = [
      "- generic [active] [ref=e1]:",
      "  - 'link \"Current language: English\" [ref=e7] [cursor=pointer]':",
      '    - /url: "#"',
      "  - menuitem [ref=e45] [cursor=pointer]:",
      "    - paragraph [ref=e46]: Calculate a Price",
      '  - textbox "What ZIP Code are you mailing from?" [ref=f7e42]: "77449"',
      '  - combobox "Time" [ref=f7e55]:',
      '    - option "before 6:00 a.m."',
      '    - option "between 8:00 a.m. - 8:30 a.m." [selected]',
      '  - checkbox "Hazardous Materials" [checked] [ref=e60]',
    ].join("\n");

    expect(ariaElements(snapshot).filter((element) => element.ref !== "e1")).toEqual([
      {
        ref: "e7",
        role: "link",
        name: "Current language: English",
        value: undefined,
        states: [],
        options: [],
      },
      {
        ref: "e45",
        role: "menuitem",
        name: "Calculate a Price",
        value: undefined,
        states: [],
        options: [],
      },
      {
        ref: "e46",
        role: "paragraph",
        name: "Calculate a Price",
        value: undefined,
        states: [],
        options: [],
      },
      {
        ref: "f7e42",
        role: "textbox",
        name: "What ZIP Code are you mailing from?",
        value: "77449",
        states: [],
        options: [],
      },
      {
        ref: "f7e55",
        role: "combobox",
        name: "Time",
        value: "between 8:00 a.m. - 8:30 a.m.",
        states: [],
        options: ["before 6:00 a.m.", "between 8:00 a.m. - 8:30 a.m."],
      },
      {
        ref: "e60",
        role: "checkbox",
        name: "Hazardous Materials",
        value: undefined,
        states: ["checked"],
        options: [],
      },
    ]);
  });

  test("a column label reads as the element's position, not a state", () => {
    const snapshot = [
      "- generic [ref=e1]:",
      '  - button "09:40" [disabled] [ref=e2] [column=4/7 "10.01 Cs"] [cursor=pointer]',
    ].join("\n");

    expect(ariaElements(snapshot)[1]).toEqual({
      ref: "e2",
      role: "button",
      name: "09:40",
      value: undefined,
      states: ["disabled"],
      options: [],
    });
  });

  test("a hint is neither the element's name nor a state", () => {
    const snapshot = [
      "- list [ref=e1]:",
      '  - button [ref=e2] [hint="icon:trash-2"]',
      '  - button "Add to cart" [ref=e3] [hint="in:Blue mug: $12 [sale]"]',
      `  - 'button "Note: it''s new" [ref=e4] [hint="in:Kid''s mug"]'`,
    ].join("\n");

    expect(ariaElements(snapshot).map(({ ref, name, states }) => [ref, name, states])).toEqual([
      ["e1", "Add to cart Note: it's new", []],
      ["e2", "", []],
      ["e3", "Add to cart", []],
      ["e4", "Note: it's new", []],
    ]);
  });

  test("an unnamed control's name includes each immediate accessible child", () => {
    const snapshot = [
      "- button [ref=e1]:",
      '  - text: "English (UK)"',
      '  - img "HU" [ref=e2]',
      '  - text: "Hungary"',
      '  - text: "€ EUR"',
    ].join("\n");

    expect(ariaElements(snapshot)[0]?.name).toBe("English (UK) HU Hungary € EUR");
  });

  test("a quoted line with a value keeps its ref and name", () => {
    const snapshot = [
      "- generic [ref=e1]:",
      `  - 'generic "Departure time: 10:25 AM." [ref=e2]': 10:25 AM`,
      `  - 'generic "It''s ours: yes" [ref=e3]':`,
    ].join("\n");

    expect(ariaElements(snapshot).map(({ ref, name }) => [ref, name])).toEqual([
      ["e1", "Departure time: 10:25 AM. It's ours: yes"],
      ["e2", "Departure time: 10:25 AM."],
      ["e3", "It's ours: yes"],
    ]);
  });
});

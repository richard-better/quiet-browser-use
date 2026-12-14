import assert from "node:assert/strict";
import { test } from "node:test";
import { composeHints, hintTargets } from "./aria-hints";
import { redactAria } from "./aria-redaction";

const parts = (part: Partial<{ icon: string; img: string; key: string; row: string }>) => ({
  icon: "",
  img: "",
  key: "",
  row: "",
  ...part,
});

test("only unnamed controls and controls whose role and name repeat are hinted", () => {
  const snapshot = [
    '- button "Add to cart" [ref=e1]',
    '- button "add to  cart" [ref=e2]',
    '- link "Add to cart" [ref=e3]',
    "- button [ref=e4]",
    '- heading "Item" [ref=e5]',
    '- heading "Item" [ref=e6]',
    '- combobox "Day" [ref=e7]:',
    '  - option "1" [ref=e8]',
    '- combobox "Month" [ref=e9]:',
    '  - option "1" [ref=e10]',
  ].join("\n");
  assert.deepEqual(
    hintTargets(snapshot).map((target) => target.ref),
    ["e1", "e2", "e4"],
  );
});

test("a row's text is shown only where a control's own marks do not tell it apart", () => {
  const hints = composeHints([
    { ref: "e1", role: "button", name: "", parts: parts({ icon: "trash", row: "Draft" }) },
    { ref: "e2", role: "button", name: "", parts: parts({ icon: "pencil", row: "Draft" }) },
    { ref: "e3", role: "button", name: "", parts: parts({ row: "Inbox 3 unread" }) },
    { ref: "e4", role: "button", name: "edit", parts: parts({ icon: "pencil", row: "Alice" }) },
    { ref: "e5", role: "button", name: "edit", parts: parts({ icon: "pencil", row: "Bob" }) },
    { ref: "e6", role: "button", name: "", parts: parts({}) },
    { ref: "e7", role: "button", name: "more", parts: parts({ row: "Same" }) },
    { ref: "e8", role: "button", name: "more", parts: parts({ row: "Same" }) },
  ]);
  assert.deepEqual(Object.fromEntries(hints), {
    e1: "icon:trash",
    e2: "icon:pencil",
    e3: "in:Inbox 3 unread",
    e4: "icon:pencil in:Alice",
    e5: "icon:pencil in:Bob",
  });
});

test("rows that begin alike show where they differ", () => {
  const common = "Stoneware dinner plate, set of four, hand glazed in Portugal";
  const hints = composeHints(
    ["white", "black"].map((colour, index) => ({
      ref: `e${index}`,
      role: "button",
      name: "add to cart",
      parts: parts({ row: `${common} - ${colour} $40.00` }),
    })),
  );
  assert.equal(hints.get("e0"), "in:…in Portugal - white $40.00");
  assert.equal(hints.get("e1"), "in:…in Portugal - black $40.00");
});

test("a hint is redacted like the text it comes from", () => {
  const redacted = redactAria(
    '- button "Show" [ref=e1] [hint="in:Card 4111 1111 1111 1111"]',
    (value) => value.replaceAll("4111 1111 1111 1111", "[redacted]"),
  );
  assert.equal(redacted, '- button "Show" [ref=e1] [hint="in:Card [redacted]"]');
});

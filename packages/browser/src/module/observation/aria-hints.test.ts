import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaElements } from "@quietlabs/browser-contract";
import { CredentialRedaction } from "../credential-redaction";
import { composeHints, hintTargets, outsideRedacted } from "./aria-hints";
import { redactAria } from "./aria-redaction";

const same = (value: string) => value;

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
    hintTargets(ariaElements(snapshot)).map((target) => target.ref),
    ["e1", "e2", "e4"],
  );
});

test("a row's text is shown only where a control's own marks do not tell it apart", () => {
  const hints = composeHints(
    [
      { ref: "e1", role: "button", name: "", parts: parts({ icon: "trash", row: "Draft" }) },
      { ref: "e2", role: "button", name: "", parts: parts({ icon: "pencil", row: "Draft" }) },
      { ref: "e3", role: "button", name: "", parts: parts({ row: "Inbox 3 unread" }) },
      { ref: "e4", role: "button", name: "edit", parts: parts({ icon: "pencil", row: "Alice" }) },
      { ref: "e5", role: "button", name: "edit", parts: parts({ icon: "pencil", row: "Bob" }) },
      { ref: "e6", role: "button", name: "", parts: parts({}) },
      { ref: "e7", role: "button", name: "more", parts: parts({ row: "Same" }) },
      { ref: "e8", role: "button", name: "more", parts: parts({ row: "Same" }) },
    ],
    same,
  );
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
    same,
  );
  assert.equal(hints.get("e0"), "in:…in Portugal - white $40.00");
  assert.equal(hints.get("e1"), "in:…in Portugal - black $40.00");
});

test("a secret across where a row is cut is redacted whole before the cut", () => {
  const secrets = new CredentialRedaction();
  secrets.add("4111111111111111", "pan");
  // The 40-character window ends inside the card number, after "4111 1111": cut first, the
  // remainder would no longer read as the card to the redactor.
  const row = "Payment method on file: Visa 4111 1111 1111 1111 on file";
  const hints = composeHints(
    [{ ref: "e1", role: "button", name: "", parts: parts({ row }) }],
    (value) => secrets.redact(value),
  );
  assert.equal(hints.get("e1"), "in:Payment method on file: Visa [redacted]…");
  assert.equal(
    composeHints([{ ref: "e1", role: "button", name: "", parts: parts({ row }) }], same).get("e1"),
    "in:Payment method on file: Visa 4111 1111…",
  );
});

test("a cut that would fall inside a redacted span leaves the whole span out", () => {
  const text = "abc [redacted] def [redacted]";
  assert.deepEqual(outsideRedacted(text, 0, 8), [0, 4]);
  assert.deepEqual(outsideRedacted(text, 6, 29), [14, 29]);
  assert.deepEqual(outsideRedacted(text, 0, 14), [0, 14]);
  assert.deepEqual(outsideRedacted(text, 6, 10), [14, 14]);
  // A hint clipped to its length loses a redacted span it would cut, not part of one.
  const icon = "x".repeat(63);
  const hints = composeHints(
    ["S3CR3T", "Other"].map((row, index) => ({
      ref: `e${index + 1}`,
      role: "button",
      name: "",
      parts: parts({ icon, row }),
    })),
    (value) => value.replace("S3CR3T", "[redacted]"),
  );
  assert.equal(hints.get("e1"), `icon:${icon} in:…`);
});

test("a hint is redacted like the text it comes from", () => {
  const redacted = redactAria(
    '- button "Show" [ref=e1] [hint="in:Card 4111 1111 1111 1111"]',
    (value) => value.replaceAll("4111 1111 1111 1111", "[redacted]"),
  );
  assert.equal(redacted, '- button "Show" [ref=e1] [hint="in:Card [redacted]"]');
});

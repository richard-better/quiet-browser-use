import assert from "node:assert/strict";
import { test } from "node:test";
import { sameObservedIdentity } from "./target-identity";

test("same observed identity ignores changing currency amounts and loading status", () => {
  assert.equal(
    sameObservedIdentity(
      { role: "tab", name: "Cheapest from Fetching results 2,996 euros" },
      { role: "tab", name: "Cheapest from Loading results 1,684 euros" },
    ),
    true,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "tab", name: "Cheapest from €2,996" },
      { role: "tab", name: "Cheapest from €1,684" },
    ),
    true,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Return, selected, 2 passengers, Jun 13" },
      { role: "button", name: "Return, expanded, 1 passenger, Jun 14" },
    ),
    true,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Choose departure Jun 13, 2027" },
      { role: "button", name: "Choose departure Jun 14, 2027" },
    ),
    true,
  );
});

test("same observed identity still rejects a changed role or stable wording", () => {
  assert.equal(
    sameObservedIdentity(
      { role: "tab", name: "Cheapest from 2,996 euros" },
      { role: "button", name: "Cheapest from 1,684 euros" },
    ),
    false,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "tab", name: "Cheapest from 2,996 euros" },
      { role: "tab", name: "Fastest from 1,684 euros" },
    ),
    false,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Flight 1" },
      { role: "button", name: "Flight 2" },
    ),
    false,
  );
});

test("same observed identity treats flight durations as live values", () => {
  assert.equal(
    sameObservedIdentity(
      { role: "radio", name: "Cheapest 24 hours 58 minutes average" },
      { role: "radio", name: "Cheapest 24 hours 40 minutes average" },
    ),
    true,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "radio", name: "Fastest 31 hr 40 min" },
      { role: "radio", name: "Fastest 29 hr 5 min" },
    ),
    true,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "radio", name: "Cheapest 24 hours 58 minutes average" },
      { role: "radio", name: "Fastest 24 hours 58 minutes average" },
    ),
    false,
  );
});

test("same observed identity keeps a text field whose name changed and a control that gained a live value", () => {
  // Google Flights: the origin combobox empties as its overlay input opens, and is named again as
  // it closes.
  assert.equal(
    sameObservedIdentity({ role: "combobox", name: "Where from?" }, { role: "combobox", name: "" }),
    true,
  );
  assert.equal(
    sameObservedIdentity({ role: "combobox", name: "" }, { role: "combobox", name: "Where from?" }),
    true,
  );
  // Google Flights: a date cell gains its fare after the calendar opens.
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Wednesday, January 20, 2027" },
      { role: "button", name: "Wednesday, January 20, 2027 , 29287 Hungarian forints" },
    ),
    true,
  );
  // Google Flights: the date picker's Done names the search it starts once a date is chosen. Its
  // date does not count toward the suffix's length; its words do.
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Done." },
      { role: "button", name: "Done. Search for one-way flights, departing on January 20, 2027" },
    ),
    true,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Done." },
      {
        role: "button",
        name: "Done. Then confirm and pay for the selected flights with your saved card on Jan 20",
      },
    ),
    false,
  );
});

test("same observed identity rejects a changed word, an emptied or gained name off a text field, and a suffix in words", () => {
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Flight 1" },
      { role: "button", name: "Flight 12" },
    ),
    false,
  );
  assert.equal(
    sameObservedIdentity({ role: "button", name: "" }, { role: "button", name: "Delete" }),
    false,
  );
  assert.equal(
    sameObservedIdentity({ role: "button", name: "Where from?" }, { role: "combobox", name: "" }),
    false,
  );
  assert.equal(
    sameObservedIdentity({ role: "button", name: "Continue" }, { role: "button", name: "" }),
    false,
  );
  assert.equal(
    sameObservedIdentity({ role: "textbox", name: "Email" }, { role: "textbox", name: "Password" }),
    false,
  );
  // A suffix in words can change what the control does.
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Continue" },
      { role: "button", name: "Continue and pay" },
    ),
    false,
  );
  assert.equal(
    sameObservedIdentity(
      { role: "button", name: "Continue" },
      { role: "button", name: "Continue - confirm purchase" },
    ),
    false,
  );
});

test("a filter choice keeps its identity when its result count is appended to its name", () => {
  const was = { role: "checkbox", name: "Is Hiring" };
  assert.equal(sameObservedIdentity(was, { role: "checkbox", name: "Is Hiring1466" }), true);
  assert.equal(
    sameObservedIdentity({ role: "link", name: "Page 1" }, { role: "link", name: "Page 12" }),
    false,
  );
  assert.equal(sameObservedIdentity(was, { role: "checkbox", name: "Is Hiring now" }), false);
});

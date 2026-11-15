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

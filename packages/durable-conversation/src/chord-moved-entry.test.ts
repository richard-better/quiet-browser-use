import { expect, test } from "bun:test";
import { track } from "@earendil-works/chord/delta";

/*
 * Chord 1.3.0 places a clone of a draft entry wherever the entry is placed, so a handle read before
 * its array was reassigned or spliced points at an element the change removed. A write through it
 * reaches neither the draft, the committed value nor the ops, and raises nothing. Every document
 * Quiet keeps changes through such a draft, so code that moves an entry builds it whole before it
 * moves (R5d-2, `packages/runtime/src/features/coding/session.ts`). The upstream report and
 * proposed fix are in `.plans/chord-moved-entry/`; once chord throws or keeps the write, these
 * tests fail and say so.
 */

type Session = { id: string; status: string };
type Sessions = { sessions: Session[] };

function sessions() {
  return track<Sessions>({
    sessions: [
      { id: "s1", status: "idle" },
      { id: "s2", status: "idle" },
    ],
  });
}

test("a write through an entry after its array is reassigned is dropped", () => {
  const change = sessions().beginChange();
  const session = change.state.sessions[0]!;
  // The most recently used session goes last.
  change.state.sessions = [...change.state.sessions.filter(({ id }) => id !== "s1"), session];
  session.status = "running";

  const prepared = change.prepare();
  expect(prepared.value.sessions).toEqual([
    { id: "s2", status: "idle" },
    { id: "s1", status: "idle" },
  ]);
  expect(JSON.stringify(prepared.ops)).not.toContain("running");
});

test("a write through an entry after it is spliced out and pushed again is dropped", () => {
  const change = sessions().beginChange();
  const session = change.state.sessions[0]!;
  change.state.sessions.splice(0, 1);
  change.state.sessions.push(session);
  session.status = "running";

  expect(change.prepare().value.sessions[1]).toEqual({ id: "s1", status: "idle" });
});

test("a write through an entry that moved in place, or was read again after it moved, is kept", () => {
  const change = sessions().beginChange();
  const first = change.state.sessions[0]!;
  change.state.sessions.reverse();
  first.status = "running";
  change.state.sessions = [...change.state.sessions];
  change.state.sessions[0]!.status = "stopped";

  expect(change.prepare().value.sessions).toEqual([
    { id: "s2", status: "stopped" },
    { id: "s1", status: "running" },
  ]);
});

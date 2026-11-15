import assert from "node:assert/strict";
import { test } from "node:test";
import { bezierPath } from "./human-input";

/** A deterministic stand-in for Math.random, so a path can be checked exactly. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

test("a human path ends exactly on its target and has 8 to 24 points by distance", () => {
  const from = { x: 10, y: 20 };
  for (const to of [
    { x: 14, y: 22 },
    { x: 300, y: 180 },
    { x: 1900, y: 1000 },
  ]) {
    const path = bezierPath(from, to, seeded(7));
    assert.deepEqual(path.at(-1), to);
    assert.ok(
      path.length >= 8 && path.length <= 24,
      `${path.length} points for ${JSON.stringify(to)}`,
    );
  }
  assert.equal(bezierPath(from, { x: 14, y: 22 }, seeded(7)).length, 8);
  assert.equal(bezierPath(from, { x: 1900, y: 1000 }, seeded(7)).length, 24);
});

test("a human path starts near its origin and bows a little off the straight line", () => {
  const from = { x: 0, y: 0 };
  const to = { x: 400, y: 0 };
  const path = bezierPath(from, to, seeded(3));
  // The first point is one step along the curve: close to the origin, not on the far side.
  assert.ok(Math.abs(path[0]!.x) < 400 / 8);
  // A straight line has no vertical offset, so any bow shows as a non-zero y.
  assert.ok(path.some((point) => Math.abs(point.y) > 1));
  // The bow stays well inside the travelled distance.
  assert.ok(path.every((point) => Math.abs(point.y) < 400 * 0.2));
});

test("the same seed gives the same path", () => {
  const to = { x: 250, y: 90 };
  assert.deepEqual(
    bezierPath({ x: 5, y: 5 }, to, seeded(42)),
    bezierPath({ x: 5, y: 5 }, to, seeded(42)),
  );
  assert.notDeepEqual(
    bezierPath({ x: 5, y: 5 }, to, seeded(42)),
    bezierPath({ x: 5, y: 5 }, to, seeded(43)),
  );
});

test("a move to the same point still yields a path that ends on it", () => {
  const point = { x: 60, y: 60 };
  const path = bezierPath(point, point, seeded(1));
  assert.equal(path.length, 8);
  assert.ok(path.every((step) => step.x === 60 && step.y === 60));
});

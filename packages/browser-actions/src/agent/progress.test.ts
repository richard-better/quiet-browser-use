import assert from "node:assert/strict";
import { test } from "node:test";
import { VisualRecovery } from "./progress";

test("visual retries notice the same field across changed inputs without stopping valid edits", () => {
  const progress = new VisualRecovery();
  for (const text of ["first", "second", "third"]) {
    progress.observe(undefined, text);
    progress.observe({ type: "type", ref: "k1:e1", text, submit: false });
  }
  assert.match(progress.notice ?? "", /Repeated edits/);
  assert.equal(progress.exhausted, false);
});

test("only repeated unchanged clicks after a warning exhaust visual recovery", () => {
  const point = { type: "click_at", x: 4, y: 7 } as const;
  const progress = new VisualRecovery();
  progress.observe(undefined, "image");
  progress.observe(point, "image");
  progress.observe(point, "image");
  assert.ok(progress.notice);
  assert.equal(progress.exhausted, false);
  progress.observe(point, "different");
  assert.equal(progress.exhausted, false);
  progress.observe(point, "different");
  progress.observe(point, "different");
  assert.equal(progress.exhausted, true);
});

test("different points or changing pixels can drive long canvas workflows", () => {
  const progress = new VisualRecovery();
  for (let i = 0; i < 40; i++) progress.observe({ type: "click_at", x: i % 2, y: 7 }, "same");
  for (let i = 0; i < 40; i++) progress.observe({ type: "click_at", x: 4, y: 7 }, String(i));
  assert.equal(progress.exhausted, false);
});

test("a stale coordinate followed by a fresh click that changes the page is progress", () => {
  const visual = new VisualRecovery();
  const click = { type: "click_at", x: 1193, y: 162 } as const;
  visual.observe(undefined, "first");
  visual.observe(click);
  visual.observe(undefined, "refreshed");
  visual.observe(click, "opened");
  assert.equal(visual.notice, undefined);
  visual.observe(click, "closed");
  assert.equal(visual.notice, undefined);
  assert.equal(visual.exhausted, false);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { reactToFrames } from "./realtime";

function harness() {
  const controller = new AbortController();
  const clicks: string[] = [];
  let push = (_frame: string) => {};
  let closed = false;
  const options = {
    signal: controller.signal,
    maxRequests: 3,
    subscribe(offer: (frame: string) => void) {
      push = offer;
      push("first");
      return () => {
        closed = true;
      };
    },
    async click(ref: string) {
      clicks.push(ref);
    },
  };
  return {
    options,
    clicks,
    controller,
    offer: (frame: string) => push(frame),
    closed: () => closed,
  };
}

test("a complete ref dispatches once before the response ends", async () => {
  const h = harness();
  await reactToFrames({
    ...h.options,
    async *decide() {
      yield "click k1:e2";
      assert.deepEqual(h.clicks, []);
      h.offer("first");
      yield ";";
      assert.deepEqual(h.clicks, ["k1:e2"]);
      yield "click k1:e3;";
    },
  });
  assert.deepEqual(h.clicks, ["k1:e2"]);
  assert.ok(h.closed());
});

test("drop a stale click and coalesce frames during inference", async () => {
  const h = harness();
  const seen: string[] = [];
  await reactToFrames({
    ...h.options,
    async *decide(frame) {
      seen.push(frame);
      if (frame === "first") {
        yield "click ";
        h.offer("second");
        h.offer("third");
        yield "e1;";
      } else yield "click e3;";
    },
  });
  assert.deepEqual(seen, ["first", "third"]);
  assert.deepEqual(h.clicks, ["e3"]);
});

test("continuous changes exhaust the request limit without clicking", async () => {
  const h = harness();
  await assert.rejects(
    reactToFrames({
      ...h.options,
      async *decide(frame) {
        h.offer(frame + "!");
        yield "click e2;";
      },
    }),
    /limit/,
  );
  assert.deepEqual(h.clicks, []);
});

test("abort a waiting subscription without another model request", async () => {
  const h = harness();
  let requests = 0;
  await assert.rejects(
    reactToFrames({
      ...h.options,
      async *decide() {
        requests++;
        yield "wait;";
      },
      onWait() {
        h.offer("first");
        setImmediate(() => h.controller.abort());
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(requests, 1);
  assert.ok(h.closed());
});

test("reject truncated and malformed commands", async () => {
  for (const token of ["click e1", "click xyz;", "click e1)();", "execute();"]) {
    const h = harness();
    await assert.rejects(
      reactToFrames({
        ...h.options,
        async *decide() {
          yield token;
        },
      }),
      /realtime command/,
    );
    assert.deepEqual(h.clicks, []);
    assert.ok(h.closed());
  }
});

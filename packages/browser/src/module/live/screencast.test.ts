import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Page } from "patchright";
import { Screencast, type ScreencastFrame, type ScreencastMetadata } from "./screencast";

const limits = { maxWidth: 640, maxHeight: 480, quality: 60 };

/** One CDP session: it accepts every command and lets a test emit the frames Chromium sends. */
class FakeSession extends EventEmitter {
  async send() {
    return {};
  }
  async detach() {}
}

/** A page whose CDP sessions are recorded, so a test can reach the session a producer holds. */
class FakePage extends EventEmitter {
  readonly sessions: FakeSession[] = [];
  context() {
    return {
      newCDPSession: async () => {
        const session = new FakeSession();
        this.sessions.push(session);
        return session;
      },
    };
  }
}

function asPage(fake: FakePage): Page {
  // SAFETY: the screencast reads only the events, context and CDP session members that FakePage
  // provides.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- FakePage stands in for Page.
  return fake as unknown as Page;
}

/** The smallest bytes the screencast reads a JPEG size from: a start-of-frame marker. */
function jpeg(width: number, height: number): string {
  const bytes = Buffer.alloc(11);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xc0;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes.toString("base64");
}

function emitFrame(session: FakeSession, timestamp?: number) {
  const metadata: ScreencastMetadata = {
    pageScaleFactor: 1,
    deviceWidth: 640,
    deviceHeight: 480,
    scrollOffsetX: 0,
    scrollOffsetY: 0,
    timestamp,
  };
  session.emit("Page.screencastFrame", { data: jpeg(640, 480), sessionId: 1, metadata });
}

test("a frame Chromium stamps is exact and one without a timestamp is not", async () => {
  const page = new FakePage();
  const screencast = new Screencast();
  const frames: ScreencastFrame[] = [];
  const stop = await screencast.subscribe(asPage(page), limits, (frame) => frames.push(frame));
  const session = page.sessions[0]!;
  emitFrame(session, Date.now() / 1000 - 2);
  emitFrame(session);
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.capturedAtExact, true);
  assert.ok(frames[0]!.capturedAt <= Date.now() - 1_900, "the stamp is the capture time");
  assert.equal(frames[1]!.capturedAtExact, false);
  assert.equal(frames[1]!.capturedAt, frames[1]!.at, "without a stamp it is the arrival time");
  await stop();
});

test("a subscriber that joins as the last one leaves gets a fresh screencast", async () => {
  const page = new FakePage();
  const screencast = new Screencast();
  const stopFirst = await screencast.subscribe(asPage(page), limits, () => {});
  // The second lookup is still pending when the first subscriber leaves and stops the producer.
  const joining = screencast.subscribe(asPage(page), limits, () => {});
  await stopFirst();
  const stopSecond = await joining;
  assert.equal(page.sessions.length, 2, "the stopped producer was replaced once");
  await stopSecond();
});

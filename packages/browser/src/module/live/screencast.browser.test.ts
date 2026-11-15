import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, type Page } from "patchright";
import { Screencast, type ScreencastFrame } from "./screencast";

const spinning =
  "<style>i{position:fixed;top:10px;left:10px;width:80px;height:80px;background:red;" +
  "animation:turn .5s linear infinite}@keyframes turn{to{transform:rotate(360deg)}}</style><i></i>";

async function until(condition: () => boolean, message: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function launchPage(width = 640, height = 480) {
  const browser = await chromium.launch({
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: true,
    // Production runs headed Chrome, which draws classic scrollbars on Linux.
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  const page: Page = await browser.newPage({ viewport: { width, height } });
  return { browser, page };
}

const limits = { maxWidth: 800, maxHeight: 600, quality: 60 };

test("subscribers on one page each receive JPEG frames from the shared screencast", async () => {
  const { browser, page } = await launchPage();
  const screencast = new Screencast();
  const first: ScreencastFrame[] = [];
  const second: ScreencastFrame[] = [];
  try {
    await page.setContent(spinning);
    const stopFirst = await screencast.subscribe(page, limits, (frame) => first.push(frame));
    const stopSecond = await screencast.subscribe(page, limits, (frame) => second.push(frame));
    await until(
      () => first.length >= 3 && second.length >= 3,
      "Both subscribers should receive frames.",
    );
    for (const frame of [first[0]!, second[0]!]) {
      assert.deepEqual(frame.data.subarray(0, 2), Buffer.from([0xff, 0xd8]));
      assert.ok(frame.width > 0 && frame.width <= 800);
      assert.ok(frame.height > 0 && frame.height <= 600);
      assert.ok(frame.metadata);
    }
    await stopFirst();
    await stopSecond();
    await screencast.forget(page);
  } finally {
    await browser.close();
  }
});

test("unsubscribing one subscriber keeps the other receiving, and the last one stops the screencast", async () => {
  const { browser, page } = await launchPage();
  const screencast = new Screencast();
  let firstCount = 0;
  let secondCount = 0;
  try {
    await page.setContent(spinning);
    const stopFirst = await screencast.subscribe(page, limits, () => (firstCount += 1));
    const stopSecond = await screencast.subscribe(page, limits, () => (secondCount += 1));
    await until(() => firstCount >= 2 && secondCount >= 2, "Both subscribers should start.");
    await stopFirst();
    const frozen = firstCount;
    const before = secondCount;
    await until(() => secondCount >= before + 3, "The remaining subscriber should keep receiving.");
    assert.equal(firstCount, frozen, "A detached subscriber receives nothing further.");
    await stopSecond();
    const stopped = secondCount;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(secondCount, stopped, "No frames flow after the last subscriber leaves.");
  } finally {
    await browser.close();
  }
});

test("a static page still yields frames through the screenshot fallback", async () => {
  const { browser, page } = await launchPage();
  const screencast = new Screencast();
  const frames: ScreencastFrame[] = [];
  try {
    await page.setContent("<h1>Static page</h1>");
    const stop = await screencast.subscribe(page, limits, (frame) => frames.push(frame));
    // Chromium may paint a frame or two as the page settles; once it goes quiet, frames come from
    // screenshots, which carry no screencast metadata.
    await until(
      () => frames.some((frame) => frame.metadata === undefined),
      "A static page should still produce frames through screenshots.",
    );
    await stop();
  } finally {
    await screencast.forget(page);
    await browser.close();
  }
});

test("a subscriber with larger limits restarts the screencast for everyone", async () => {
  const { browser, page } = await launchPage(1280, 800);
  const screencast = new Screencast();
  const small: ScreencastFrame[] = [];
  const large: ScreencastFrame[] = [];
  try {
    await page.setContent(spinning);
    const stopSmall = await screencast.subscribe(
      page,
      { maxWidth: 320, maxHeight: 240, quality: 50 },
      (frame) => small.push(frame),
    );
    await until(() => small.length >= 2, "The small subscriber should receive frames.");
    assert.ok(small.every((frame) => frame.width <= 320));
    const stopLarge = await screencast.subscribe(page, limits, (frame) => large.push(frame));
    await until(
      () => large.some((frame) => frame.width > 320),
      "Frames should grow to the larger limits.",
    );
    await stopSmall();
    await stopLarge();
    await screencast.forget(page);
  } finally {
    await browser.close();
  }
});

test("closing the page calls onClose for subscribers still attached", async () => {
  const { browser, page } = await launchPage();
  const screencast = new Screencast();
  let closed = 0;
  let frames = 0;
  try {
    await page.setContent(spinning);
    const stop = await screencast.subscribe(
      page,
      limits,
      () => (frames += 1),
      () => (closed += 1),
    );
    await until(() => frames >= 1, "The subscriber should receive a frame before close.");
    await page.close();
    await until(() => closed === 1, "onClose should run once when the page closes.");
    await stop();
    assert.equal(closed, 1);
  } finally {
    await browser.close();
  }
});

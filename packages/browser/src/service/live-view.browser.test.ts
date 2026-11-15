import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { OwnerInputNotDispatchedError } from "@quietlabs/browser-contract";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { BrowserModule } from "../module";
import { createBrowserHost } from "../testing/http-host";
import { createBrowserFixture } from "../testing/fixture";
import { LiveView } from "../module/live/live-view";
import { testSessions } from "../testing/sessions";

test("live transport views two tabs without invalidating refs and supports repeated owner input", async () => {
  const browser = await chromium.launch({
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: true,
    // Production runs headed Chrome, which draws classic scrollbars on Linux.
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  const context = await browser.newContext();
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-live-"));
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "synthetic-live-view-test-token-1234567890";
  const host = await createBrowserHost({ module, token, identities: () => ["owner"] });
  const client = new BrowserServiceClient(host.origin, token).capability("session", "run");
  try {
    const one = await client.execute("browser_open", { identity: "owner", url: fixture.origin });
    const two = await client.execute("browser_open", {
      identity: "owner",
      url: fixture.origin + "/ticket-help",
    });
    assert.equal(one.status, "succeeded");
    assert.equal(two.status, "succeeded");
    const tabs = await client.liveTabs();
    assert.equal(tabs.tabs.length, 2);
    assert.equal(tabs.tabs.find((tab) => tab.active)?.id, two.tab);
    const frame = await client.liveFrame(one.tab!);
    const other = await client.liveFrame(two.tab!, undefined, "full");
    assert.notEqual(frame.data, other.data);
    assert.equal(frame.mimeType, "image/jpeg");
    const ref = one.observation!.elements.find((item) => item.role === "textbox")!;
    assert.ok(ref);
    assert.equal(
      (
        await client.execute("browser_act", {
          tab: one.tab!,
          action: { type: "fill", target: ref.ref, text: "before" },
        })
      ).status,
      "succeeded",
    );
    await assert.rejects(
      client.liveInput(one.tab!, 0, frame.id, { type: "type", text: "forbidden" }),
      OwnerInputNotDispatchedError,
    );
    const handoff = await client.takeControl(one.tab!);
    const owned = await client.liveFrame(one.tab!);
    await assert.rejects(
      client.liveInput(one.tab!, handoff.generation, frame.id, { type: "type", text: "stale" }),
      OwnerInputNotDispatchedError,
    );
    const page = context.pages()[0]!;
    const bounds = await page.getByRole("textbox").first().boundingBox();
    assert.ok(bounds);
    await client.liveInput(one.tab!, handoff.generation, owned.id, {
      type: "click",
      x: bounds.x + 5,
      y: bounds.y + 5,
    });
    await client.liveInput(one.tab!, handoff.generation, owned.id, {
      type: "press",
      key: "ControlOrMeta+A",
    });
    await client.liveInput(one.tab!, handoff.generation, owned.id, { type: "type", text: "hello" });
    await client.liveInput(one.tab!, handoff.generation, owned.id, {
      type: "type",
      text: " world",
    });
    assert.equal(await page.getByRole("textbox").first().inputValue(), "hello world");
    const originalViewport = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    // The page keeps the size Quiet worked at; clients scale the picture instead.
    await client.liveInput(one.tab!, handoff.generation, owned.id, { type: "scroll", x: 0, y: 40 });
    assert.deepEqual(
      await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
      originalViewport,
    );
    const afterInput = await client.liveFrame(one.tab!);
    assert.equal(afterInput.width, owned.width);
    assert.equal(afterInput.height, owned.height);
    await page.goto(fixture.origin + "/ticket-help");
    await assert.rejects(
      client.liveInput(one.tab!, handoff.generation, owned.id, { type: "press", key: "Enter" }),
      OwnerInputNotDispatchedError,
    );
    const navigated = await client.liveFrame(one.tab!);
    assert.equal(navigated.url, fixture.origin + "/ticket-help");
    await client.resume(one.tab!, handoff.generation);
    assert.deepEqual(
      await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
      originalViewport,
    );
    await assert.rejects(
      client.liveInput(one.tab!, handoff.generation, navigated.id, { type: "press", key: "Enter" }),
      OwnerInputNotDispatchedError,
    );
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/held", async (route) => {
      entered();
      await gate;
      await route.fulfill({ body: "<h1>Done</h1>", contentType: "text/html" });
    });
    const running = client.execute("browser_act", {
      tab: one.tab!,
      action: { type: "navigate", url: fixture.origin + "/held" },
    });
    await started;
    try {
      const during = await client.liveFrame(one.tab!);
      assert.ok(during.data.length);
      assert.equal((await client.liveTabs()).tabs.find((tab) => tab.active)?.id, one.tab);
    } finally {
      release();
    }
    assert.equal((await running).status, "succeeded");
    await client.finish();
    await assert.rejects(client.liveFrame(one.tab!));
  } finally {
    await host.close();
    await module.close();
    await context.close();
    await browser.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** Reads the encoded pixel size from a base64 JPEG's start-of-frame marker. */
function jpegSize(data: string) {
  const bytes = Buffer.from(data, "base64");
  for (let offset = 2; offset < bytes.length;) {
    const marker = bytes[offset + 1]!;
    const length = bytes.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3)
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    offset += 2 + length;
  }
  throw new Error("JPEG has no start-of-frame marker.");
}

test("compact previews fit a Picture in Picture window while keeping page coordinates", async () => {
  const browser = await chromium.launch({
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const live = new LiveView();
  try {
    await page.setContent(
      '<div style="height:100%;background:linear-gradient(90deg,#f00,#00f)">' +
        "Quiet ".repeat(4000) +
        "</div>",
    );
    const full = await live.preview(page, () => 1);
    const compact = await live.preview(page, () => 1, "compact");
    assert.deepEqual(jpegSize(full.data), { width: 1600, height: 1000 });
    assert.deepEqual(jpegSize(compact.data), { width: 640, height: 400 });
    assert.equal(compact.width, 1600);
    assert.equal(compact.height, 1000);
    assert.ok(
      Buffer.byteLength(compact.data, "base64") * 4 < Buffer.byteLength(full.data, "base64"),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    assert.deepEqual(jpegSize((await live.preview(page, () => 1, "compact")).data), {
      width: 296,
      height: 640,
    });
  } finally {
    await live.forget(page);
    await browser.close();
  }
});

test("live input rejects resized views, permits scroll bursts, and idle cleanup detaches views", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const live = new LiveView();
  try {
    await page.setContent(
      '<div style="height:5000px"><input aria-label="Text"><input type="range" value="0" style="width:300px"></div>',
    );
    const preview = await live.preview(page, () => 1);
    assert.equal(preview.width, 900);
    assert.deepEqual(jpegSize(preview.data), { width: 900, height: 600 });
    await assert.rejects(
      live.input(page, 1, preview.id, { type: "type", text: "readonly" }, () => {}),
      OwnerInputNotDispatchedError,
    );
    const frame = await live.frame(page, () => 1);
    const slider = await page.getByRole("slider").boundingBox();
    assert.ok(slider);
    await live.input(
      page,
      1,
      frame.id,
      {
        type: "drag",
        from: { x: slider.x + 5, y: slider.y + slider.height / 2 },
        to: { x: slider.x + slider.width - 5, y: slider.y + slider.height / 2 },
      },
      () => {},
    );
    assert.ok(Number(await page.getByRole("slider").inputValue()) > 90);
    await live.input(page, 1, frame.id, { type: "scroll", x: 0, y: 100 }, () => {});
    await live.input(page, 1, frame.id, { type: "scroll", x: 0, y: 100 }, () => {});
    await page.setViewportSize({ width: 800, height: 600 });
    await assert.rejects(
      live.input(page, 1, frame.id, { type: "click", x: 30, y: 30 }, () => {}),
      OwnerInputNotDispatchedError,
    );
    await live.forget(page);
    await assert.rejects(
      live.input(page, 1, frame.id, { type: "click", x: 30, y: 30 }, () => {}),
      OwnerInputNotDispatchedError,
    );
    const refreshed = await live.frame(page, () => 1);
    assert.equal(refreshed.width, 800);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await live.frame(page, () => 1);
    t.mock.timers.tick(10_001);
    t.mock.timers.reset();
    await assert.rejects(
      live.input(page, 1, refreshed.id, { type: "type", text: "expired" }, () => {}),
      OwnerInputNotDispatchedError,
    );
    await page.close();
    await assert.rejects(live.frame(page, () => 1));
  } finally {
    await live.forget(page);
    await browser.close();
  }
});

test("continuous live frames allow scroll then click and typing on the displayed frame", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const live = new LiveView();
  try {
    await page.setContent(
      '<style>body{height:9000px}input{position:fixed;top:20px;left:20px}i{position:fixed;top:70px;width:80px;height:80px;background:red;animation:turn .5s linear infinite}@keyframes turn{to{transform:rotate(360deg)}}</style><input aria-label="Message"><i></i>',
    );
    let frame = await live.frame(page, () => 1);
    const started = performance.now();
    for (let index = 0; index < 12; index++) {
      await page.evaluate((y) => window.scrollTo(0, y), (index + 1) * 100);
      await live.input(page, 1, frame.id, { type: "click", x: 30, y: 30 }, () => {});
      await live.input(page, 1, frame.id, { type: "press", key: "End" }, () => {});
      await live.input(page, 1, frame.id, { type: "type", text: "a" }, () => {});
      const next = await live.frame(page, () => 1, frame.id);
      assert.notEqual(next.id, frame.id);
      frame = next;
    }
    assert.equal(await page.getByRole("textbox").inputValue(), "a".repeat(12));
    t.diagnostic(
      `12 scrolling, clicking, typing and frame updates completed in ${Math.round(performance.now() - started)}ms`,
    );
  } finally {
    await live.forget(page);
    await browser.close();
  }
});

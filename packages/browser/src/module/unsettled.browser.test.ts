import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { renderActResult } from "@quietlabs/browser-actions";
import { chromium, type Browser } from "patchright";
import { z } from "zod";
import { BrowserModule } from "./index";
import { testSessions } from "../testing/sessions";

/** A quote that takes longer to come than a settle waits, as a slow search's results do. */
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://site");
  if (url.pathname === "/v1/quote") {
    setTimeout(() => response.end("Quote 42"), 2_500);
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(`<!doctype html><title>Quote</title><h1>Quote</h1>
    <button onclick="fetch('/v1/quote?token=hunter2').then((r) => r.text()).then((t) => { document.querySelector('output').textContent = t })">Get quote</button><output></output>`);
});
let browser: Browser;
let directory: string;
let origin = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  directory = await mkdtemp(join(tmpdir(), "quiet-unsettled-"));
});
after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

test("a result read before the page went quiet says so and names what it waited on", async () => {
  const browserModule = new BrowserModule({
    sessions: testSessions({ temporaryContext: () => browser.newContext() }),
    credentials: { list: async () => [], read: async () => Promise.reject(new Error("none")) },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const capability = browserModule.bind(crypto.randomUUID(), ["temporary"]);
  try {
    const opened = await capability.execute("browser_open", {
      url: origin + "/",
      identity: "temporary",
    });
    assert.equal(opened.observation!.settled, undefined);
    const tab = opened.tab!;
    const button = opened.observation!.elements.find((element) => element.name === "Get quote")!;
    const clicked = await capability.execute("browser_act", {
      tab,
      action: { type: "click", target: button.ref },
    });
    assert.equal(clicked.status, "succeeded");
    assert.equal(clicked.observation!.settled, false);
    assert.deepEqual(clicked.observation!.pending, [`GET ${origin}/v1/quote`]);
    assert.doesNotMatch(clicked.observation!.text, /Quote 42/);

    await sleep(2_500);
    const later = await capability.execute("browser_observe", { tab });
    assert.match(later.observation!.text, /Quote 42/);
    assert.equal(later.observation!.settled, undefined);
    assert.equal(later.observation!.pending, undefined);
  } finally {
    await browserModule.close();
  }
});

test("the model reads that the page was still loading, and what it waited on", () => {
  const snapshot = { url: "https://site.example/", title: "Quote", tabs: [], text: "", full: "" };
  const text = renderActResult({
    ok: true,
    snapshot: { ...snapshot, pending: ["GET https://site.example/v1/quote"] },
  });
  assert.match(text, /still loading .*GET https:\/\/site\.example\/v1\/quote.*wait for text/);
  assert.doesNotMatch(renderActResult({ ok: true, snapshot }), /still loading/);
});

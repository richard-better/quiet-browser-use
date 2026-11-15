import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { z } from "zod";
import type { BrowserCapability, BrowserResult } from "@quietlabs/browser-contract";
import { BrowserModule } from "./index";
import { PlaywrightBlocker } from "./page-shields";
import { testSessions } from "../testing/sessions";

/**
 * Pages are served from 127.0.0.1 and ads from localhost on the same port, so a filter for
 * localhost separates them while one server records every request either host received.
 */
const requests: string[] = [];
let origin = "";
let adOrigin = "";
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
  requests.push(url.host + url.pathname + url.search);
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (url.pathname === "/article") {
    response.end(`<!doctype html><title>Article</title><h1>City news</h1><p>The council met today.</p>
<img src="/logo.png" alt="Masthead">
<iframe title="Partner" src="/partner"></iframe>
<iframe title="Advertisement" src="${adOrigin}/ad"></iframe>
<div class="ad-slot">Sponsored offer</div>
<script src="${adOrigin}/tracker.js"></script>
<script>setTimeout(() => { const frame = document.createElement("iframe"); frame.title = "Late advertisement"; frame.src = "${adOrigin}/late-ad"; document.body.append(frame); }, 50);</script>`);
    return;
  }
  if (url.pathname === "/partner") {
    response.end("<!doctype html><p>Partner weather widget</p>");
    return;
  }
  if (url.pathname === "/ad" || url.pathname === "/late-ad") {
    response.end("<!doctype html><p>Buy AdCorp gadgets</p>");
    return;
  }
  if (url.pathname === "/tracker.js") {
    response.setHeader("content-type", "text/javascript");
    response.end('document.body.append("Tracked visitor")');
    return;
  }
  if (url.pathname === "/logo.png") {
    response.setHeader("content-type", "image/png");
    response.end();
    return;
  }
  response.end("");
});
let browser: Browser;
let directory: string;
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${port}`;
  adOrigin = `http://localhost:${port}`;
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  directory = await mkdtemp(join(tmpdir(), "quiet-page-shields-"));
});
after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

function module(options: { adBlocker?: PlaywrightBlocker }) {
  return new BrowserModule({
    sessions: testSessions({ temporaryContext: () => browser.newContext() }),
    credentials: { list: async () => [], read: async () => Promise.reject(new Error("none")) },
    artifactDirectory: directory,
    onHandoff: async () => {},
    ...options,
  });
}
const adBlocker = () => PlaywrightBlocker.parse("||localhost^\n##.ad-slot");

async function open(capability: BrowserCapability, path: string) {
  const opened = await capability.execute("browser_open", {
    url: origin + path,
    identity: "temporary",
  });
  assert.equal(opened.status, "succeeded");
  return opened.tab!;
}
/** Observes until the page text satisfies `done`, as the model would on its next turn. */
async function observeUntil(
  capability: BrowserCapability,
  tab: string,
  done: (text: string) => boolean,
) {
  const deadline = Date.now() + 10_000;
  let result: BrowserResult;
  do {
    result = await capability.execute("browser_observe", { tab, full: true });
    if (done(result.observation!.text)) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  return result.observation!.text;
}
const madeTo = (host: string) => requests.filter((request) => request.startsWith(host));

test("ads and trackers are neither requested nor shown, while the page and its own frames load", async () => {
  requests.length = 0;
  const browserModule = module({ adBlocker: adBlocker() });
  const capability = browserModule.bind(crypto.randomUUID(), ["temporary"]);
  try {
    const tab = await open(capability, "/article");
    const text = await observeUntil(
      capability,
      tab,
      (current) => current.includes("Partner weather widget") && !current.includes("Sponsored"),
    );
    assert.match(text, /The council met today\./);
    assert.match(text, /Partner weather widget/);
    assert.doesNotMatch(text, /AdCorp|Sponsored offer|Tracked visitor|blocked/i);
    assert.doesNotMatch(text, /Advertisement/);
    assert.deepEqual(madeTo(new URL(adOrigin).host), []);
    assert.ok(requests.includes(`${new URL(origin).host}/logo.png`));
  } finally {
    await browserModule.close();
  }
});

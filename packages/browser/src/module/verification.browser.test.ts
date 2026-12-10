import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browserAction, openCapabilitySession, snapshotRef } from "@quietlabs/browser-actions";
import { chromium, type Browser } from "patchright";
import { z } from "zod";
import { BrowserModule } from "./index";
import { pageSnapshot } from "./observation/aria-observation";
import { testSessions } from "../testing/sessions";

/**
 * A page like Cloudflare's interstitial: the widget is a cross-origin iframe inside a closed
 * shadow root, added late, and its checkbox only counts a click that lands on it.
 */
const clicks: string[] = [];
let origin = "";
let browser: Browser;
let directory: string;
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
  if (url.pathname === "/clicked") {
    clicks.push("checkbox");
    response.writeHead(204).end();
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(`<!doctype html><title>Just a moment...</title>
<h1>Performing security verification</h1><p>This page is displayed while the site verifies you are not a bot.</p>
<div id="host" style="margin:40px 0 0 80px"></div>
<script>
addEventListener("message", (event) => event.data === "checkbox" && fetch("/clicked"));
${
  url.searchParams.has("nowidget")
    ? ""
    : `setTimeout(() => {
  const root = document.getElementById("host").attachShadow({ mode: "closed" });
  const frame = document.createElement("iframe");
  frame.src = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/f/test";
  frame.style.cssText = "width:300px;height:65px;border:0";
  root.append(frame);
}, 1500);`
}
</script>`);
});

const widget = () => `<!doctype html><body style="margin:0;background:#f9f9f9">
<div style="position:absolute;left:9px;top:20px;width:20px;height:20px;border:2px solid #333" id="box"></div>
<span style="position:absolute;left:50px;top:24px">Verify you are human</span>
<script>document.getElementById("box").addEventListener("click", () => parent.postMessage("checkbox", "*"));</script>`;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  directory = await mkdtemp(join(tmpdir(), "quiet-verification-"));
});
after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

async function session(timeoutMs?: number) {
  const context = await browser.newContext();
  await context.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: widget() }),
  );
  const module = new BrowserModule({
    sessions: testSessions({ temporaryContext: async () => context }),
    credentials: { list: async () => [], read: async () => Promise.reject(new Error("none")) },
    artifactDirectory: directory,
    onHandoff: async () => {},
    timeoutMs,
  });
  return { context, module, capability: module.bind(crypto.randomUUID(), ["temporary"]) };
}

test("a verification page whose widget has not arrived says to wait, not reload", async () => {
  // A short timeout bounds how long opening waits out the passive check.
  const { module, capability } = await session(500);
  try {
    const opened = await capability.execute("browser_open", {
      url: `${origin}/?nowidget`,
      identity: "temporary",
    });
    const loading = await capability.execute("browser_observe", { tab: opened.tab!, full: true });
    assert.doesNotMatch(loading.observation!.text, /checkbox/);
    assert.match(loading.observation!.text, /still loading[^\n]*do not reload/);
  } finally {
    await module.close();
  }
});

test("a Turnstile checkbox in a closed shadow root is shown and clicked where a person clicks it", async () => {
  clicks.length = 0;
  const { context, module, capability } = await session();
  try {
    const opened = await capability.execute("browser_open", {
      url: origin,
      identity: "temporary",
    });
    const tab = opened.tab!;
    // Opening waits out the passive check until the widget shows itself.
    assert.match(opened.observation!.text, /Verify you are human \(Cloudflare\)/);

    let text = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !/Verify you are human \(Cloudflare\)/.test(text)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      text = (await capability.execute("browser_observe", { tab, full: true })).observation!.text;
    }
    assert.match(text, /checkbox "Verify you are human \(Cloudflare\)" \[ref=[^\]]+:vw1\]/);
    const observed = await capability.execute("browser_observe", { tab, full: true });
    const control = observed.observation!.elements.find((element) =>
      element.name.startsWith("Verify you are human"),
    )!;
    assert.equal(control.role, "checkbox");
    // The page's own aria snapshot, which every observation was built on, has nothing to act on.
    const plain = await context.newPage();
    await plain.goto(origin);
    await plain.waitForTimeout(2_500);
    assert.equal(plain.frames().length, 2);
    assert.doesNotMatch(await pageSnapshot(plain), /checkbox|iframe|Verify you are human/);
    await plain.close();
    assert.deepEqual(clicks, []);
    const clicked = await capability.execute("browser_act", {
      tab,
      action: { type: "click", target: control.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(clicks, ["checkbox"]);
  } finally {
    await module.close();
  }
});

test("a helper checks the Turnstile checkbox by the ref its page snapshot shows", async () => {
  clicks.length = 0;
  const { module, capability } = await session();
  try {
    const helper = await openCapabilitySession({ capability, start: { url: origin } });
    let ref: string | undefined;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !ref) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const { text } = await helper.snapshot();
      ref = /checkbox "Verify you are human \(Cloudflare\)" (\[ref=[^\]]+\])/.exec(text)?.[1];
    }
    assert.ok(ref, "The snapshot shows the widget's checkbox.");
    // As a check action takes the ref the model copied, mark and all.
    const action = browserAction.parse({
      type: "check",
      ref: snapshotRef.parse(ref),
      checked: true,
    });
    const checked = await helper.act(action);
    assert.equal(checked.ok, true, checked.message);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(clicks, ["checkbox"]);
  } finally {
    await module.close();
  }
});

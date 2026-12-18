import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "patchright";
import { z } from "zod";
import { snapshotReads } from "./isolated";
import { browserTools } from "@quietlabs/browser-contract";
import { ariaObservation, pageSnapshot } from "./aria-observation";

test("observing a newly committed document waits for its parser-blocked body", async () => {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = createServer(async (request, response) => {
    if (request.url === "/blocking.js") {
      requested.resolve();
      await release.promise;
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end("");
    } else {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<!doctype html><html><head><script src="/blocking.js"></script></head><body><h1>Shipping price $34.00</h1></body></html>',
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).parse(server.address());
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: "commit" });
    await requested.promise;
    assert.equal(await page.evaluate(() => document.body === null), true);
    const observation = pageSnapshot(page);
    // Handle a rejection now while the following CDP read orders release after snapshot dispatch.
    void observation.catch(() => {});
    assert.equal(await page.evaluate(() => document.readyState), "loading");
    release.resolve();
    assert.match(await observation, /Shipping price \$34\.00/);
  } finally {
    release.resolve();
    await browser.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("snapshot annotations use one isolated evaluation per frame", async (t) => {
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<button>Open</button><h2 style="opacity:0">Hidden text</h2><iframe srcdoc="<button>Nested</button>"></iframe>`,
    );
    const calls = page.frames().map((frame) => t.mock.method(frame, "evaluate"));
    const snapshot = await ariaObservation(
      page,
      browserTools.browser_observe.schema.parse({ tab: "k1" }),
      undefined,
      (value) => value,
    );
    assert.match(snapshot.text, /Open/);
    assert.match(snapshot.text, /Nested/);
    assert.doesNotMatch(snapshot.text, /Hidden text/);
    assert.deepEqual(
      calls.map((call) => call.mock.callCount()),
      [1, 1],
    );
    const { main } = snapshotReads(page);
    const reads = await Promise.all([
      main(() => {
        throw new Error("unavailable");
      }, undefined),
      main((value) => value, "ok"),
    ]);
    assert.deepEqual(reads, [null, "ok"]);
    assert.equal(
      await main(() => document.querySelector("button")?.textContent, undefined),
      "Open",
    );
    assert.equal(calls[0]!.mock.callCount(), 3);
  } finally {
    await browser.close();
  }
});

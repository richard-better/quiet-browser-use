import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "patchright";
import { z } from "zod";
import { pageSnapshot } from "./aria-observation";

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

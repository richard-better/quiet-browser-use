import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { chromium } from "patchright";
import { NetworkLog } from "./network-log";
import { defaultScrubber } from "../../scrubber";

test("a real redirect with a cookie and a code is logged without the code, cookie or password", async () => {
  const server = createServer((request, response) => {
    if (request.url?.startsWith("/start")) {
      response.writeHead(302, {
        location: "/callback?code=abc123",
        "set-cookie": "sid=s3cret; Path=/; HttpOnly",
      });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<p>done</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: the server listens on a TCP port, so address() is AddressInfo rather than a pipe path.
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  try {
    const page = await browser.newPage();
    const log = new NetworkLog(() => ["hunter2-pass"], { scrubber: defaultScrubber });
    log.attach(page, () => 0);
    await page.goto(`${origin}/start?q=hunter2-pass`);
    await page.waitForLoadState("load");
    const har = log.toHar();
    const text = JSON.stringify(har.log.entries);
    for (const leaked of ["abc123", "s3cret", "hunter2-pass"]) {
      assert.equal(text.includes(leaked), false, `${leaked} leaked`);
    }
    const redirect = har.log.entries.find((entry) => entry.response.status === 302);
    assert.ok(redirect, "the redirect is recorded");
    assert.equal(redirect.response.redirectURL, `${origin}/callback?code=[redacted]`);
    assert.deepEqual(redirect.request.queryString, [{ name: "q", value: "[redacted]" }]);
    assert.ok(har.log.entries.some((entry) => entry.response.status === 200));
    assert.ok(har.log.entries.every((entry) => entry.request.cookies.length === 0));
  } finally {
    await browser.close();
    server.close();
  }
});

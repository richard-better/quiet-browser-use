import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBrowserLauncher } from "./local-launcher";

test("a headless launch sends the user agent and client hints a headed Chromium sends", async () => {
  const headers: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((request, response) => {
    headers.push(request.headers);
    response.setHeader("content-type", "text/html");
    response.end("<title>Seen</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/`;
  const directory = await mkdtemp(join(tmpdir(), "quiet-launcher-"));
  const opened = await localBrowserLauncher({
    stateDirectory: directory,
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: true,
  }).open();
  const account = await opened.accountContext("profile", {});
  try {
    const temporary = await opened.temporaryContext({});
    for (const context of [temporary, account.context]) {
      const page = await context.newPage();
      await page.goto(url);
      assert.equal(await page.evaluate(() => navigator.language), "en-US");
      assert.equal(headers.at(-1)?.["accept-language"], "en-US,en");
      const agent = await page.evaluate(() => navigator.userAgent);
      assert.doesNotMatch(agent, /Headless/u);
      assert.match(agent, /Chrome\/\d+\.0\.0\.0/u);
      assert.doesNotMatch(String(headers.at(-1)?.["user-agent"]), /Headless/u);
      assert.doesNotMatch(String(headers.at(-1)?.["sec-ch-ua"] ?? ""), /Headless/u);
    }
  } finally {
    await account.close();
    await opened.close();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

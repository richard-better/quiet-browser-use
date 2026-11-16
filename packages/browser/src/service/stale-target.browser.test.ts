import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { chromium } from "patchright";
import { openCapabilitySession } from "@quietlabs/browser-actions";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { BrowserModule } from "../module";
import { createBrowserHost } from "../testing/http-host";
import { testSessions } from "../testing/sessions";

test("an undispatched stale target is observed and chosen afresh across the host boundary", async () => {
  let saves = 0;
  const server = createServer((request, response) => {
    if (request.url === "/save") {
      saves++;
      response.end("Saved");
    } else {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        "<button onclick=\"fetch('/save',{method:'POST'}).then(()=>document.body.innerHTML='<h1>Saved</h1>')\">Save</button>",
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const directory = await mkdtemp(join(tmpdir(), "quiet-stale-target-"));
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  const module = new BrowserModule({
    sessions: testSessions({ temporaryContext: () => browser.newContext() }),
    artifactDirectory: directory,
    credentials: {
      async list() {
        return [];
      },
      async read() {
        throw new Error("No credentials");
      },
    },
    async onHandoff() {},
  });
  const token = crypto.randomUUID() + crypto.randomUUID();
  const host = await createBrowserHost({ module, token, identities: () => ["temporary"] });
  const capability = new BrowserServiceClient(host.origin, token).capability(
    "stale-test",
    crypto.randomUUID(),
  );
  try {
    const session = await openCapabilitySession({
      capability,
      start: { url: `http://127.0.0.1:${port}/` },
    });
    const saveRef = (text: string) => text.match(/button "Save" \[ref=([^\]]+)\]/)?.[1];
    const stale = saveRef((await session.snapshot()).text);
    assert.ok(stale);
    // The page changes under the observed ref before the click reaches the host.
    const navigated = await capability.execute("browser_act", {
      tab: session.tab(),
      action: { type: "navigate", url: `http://127.0.0.1:${port}/?revision=2` },
    });
    assert.equal(navigated.status, "succeeded");

    const rejected = await session.act({ type: "click", ref: stale });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.recovery, "observe");
    assert.equal(saves, 0);
    const fresh = saveRef(rejected.snapshot.text);
    assert.ok(fresh);
    assert.notEqual(fresh, stale);

    const clicked = await session.act({ type: "click", ref: fresh });
    assert.equal(clicked.ok, true, clicked.message);
    let page = clicked.snapshot;
    for (let attempt = 0; !page.text.includes("Saved") && attempt < 20; attempt++)
      page = await session.snapshot();
    assert.ok(page.text.includes("Saved"));
    assert.equal(saves, 1);
  } finally {
    await capability.finish();
    await host.close();
    await module.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

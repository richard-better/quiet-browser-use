import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { chromium } from "patchright";
import { openCapabilitySession } from "@quietlabs/browser-actions";
import { runFastBrowserTask } from "@quietlabs/browser-actions/evals/fast-loop";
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
    let decisions = 0;
    const result = await runFastBrowserTask({
      goal: "Save once",
      session,
      async decide({ page }) {
        decisions++;
        const ref = page.text.match(/button "Save" \[ref=([^\]]+)\]/)?.[1];
        if (decisions === 1) {
          const navigated = await capability.execute("browser_act", {
            tab: session.tab(),
            action: { type: "navigate", url: `http://127.0.0.1:${port}/?revision=2` },
          });
          assert.equal(navigated.status, "succeeded");
        }
        return {
          operation: ref ? "CLICK" : "DONE",
          ref,
          operationConfidence: 1,
          usage: { input: 0, output: 0 },
          milliseconds: 0,
        };
      },
      async writeText() {
        throw new Error("No text field");
      },
      async verify({ page }) {
        return { ok: saves === 1 && page.text.includes("Saved") };
      },
    });
    assert.equal(result.status, "done", result.reason);
    assert.equal(saves, 1);
    assert.equal(result.trace[0]?.outcome, "rejected");
    assert.equal(
      result.trace.filter((step) => step.action?.type === "click" && step.outcome === "executed")
        .length,
      1,
    );
    assert.notEqual(result.trace[0]?.pick?.ref, result.trace[1]?.pick?.ref);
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

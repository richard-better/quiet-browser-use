import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { createBrowserHost } from "../testing/http-host";
import { browserModuleTests } from "../testing/module-tests";

const suite = browserModuleTests();

const PHONE = "+36 30 555 0142";
const TOKEN = "fixture-browser-host-token-0123456789abcdef";

/** A run of the service over HTTP, as a host drives it, with the module behind it. */
async function serviceRun() {
  const s = await suite.setup({ humanInput: false });
  const host = await createBrowserHost({
    module: s.module,
    token: TOKEN,
    identities: () => ["owner"],
  });
  const run = new BrowserServiceClient(host.origin, TOKEN).capability("session", "run");
  return {
    run,
    async close() {
      await host.close();
      await s.close();
    },
  };
}

test(
  "a variable is typed by name: the site receives the value and nothing returned shows it",
  { timeout: 20_000 },
  async () => {
    const { run, close } = await serviceRun();
    try {
      await run.setVariables({ phone: { value: PHONE } });
      const opened = await suite.open(run, "/ticket-form");
      const tab = suite.tab(opened);
      const typed = await run.execute("browser_batch", {
        tab,
        actions: [
          { type: "fill", target: suite.ref(opened, "Title"), text: "Callback" },
          {
            type: "fill",
            target: suite.ref(opened, "Message"),
            text: "Call me on %phone% after six",
          },
        ],
      });
      assert.equal(typed.status, "succeeded", typed.message);
      const read = await run.execute("browser_observe", { tab, full: true });
      assert.equal(read.status, "succeeded");
      assert.match(read.observation!.text, /\[redacted\]/);
      const facade = await run.execute("browser_run", {
        tab,
        code: "return await page.getByLabel('Message').inputValue();",
      });
      assert.equal(facade.status, "succeeded", facade.message);
      const submitted = await run.execute("browser_act", {
        tab,
        action: { type: "click", target: suite.ref(read, "Submit ticket") },
      });
      assert.equal(submitted.status, "succeeded", submitted.message);
      assert.deepEqual(suite.fixture.submissions.at(-1)?.message, `Call me on ${PHONE} after six`);
      // A failure would save evidence of the tab; none is kept once the task holds a secret.
      const failed = await run.execute("browser_act", {
        tab,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.equal(failed.artifacts?.length ?? 0, 0);
      for (const result of [opened, typed, read, facade, submitted, failed])
        assert.equal(JSON.stringify(result).includes(PHONE), false);
    } finally {
      await close();
    }
  },
);

test(
  "an unknown variable, or one bound to another site, fails the fill and types nothing",
  { timeout: 20_000 },
  async () => {
    const { run, close } = await serviceRun();
    try {
      await run.setVariables({
        phone: { value: PHONE },
        passport: { value: "BA1234567", origins: ["https://passports.example"] },
      });
      const opened = await suite.open(run, "/ticket-form");
      const tab = suite.tab(opened);
      const message = suite.ref(opened, "Message");
      const unknown = await run.execute("browser_act", {
        tab,
        action: { type: "fill", target: message, text: "%mobile%" },
      });
      assert.equal(unknown.status, "failed");
      assert.match(unknown.message!, /No variable is named %mobile%.*%phone%, %passport%/);
      const elsewhere = await run.execute("browser_act", {
        tab,
        action: { type: "fill", target: message, text: "Passport %passport%" },
      });
      assert.equal(elsewhere.status, "failed");
      assert.match(elsewhere.message!, /%passport% may not be typed on http:\/\/127\.0\.0\.1/);
      const facade = await run.execute("browser_run", {
        tab,
        code: "return await page.getByLabel('Message').inputValue();",
      });
      assert.equal(facade.status, "succeeded", facade.message);
      assert.equal(facade.code?.output, "");
      for (const result of [unknown, elsewhere, facade])
        assert.equal(JSON.stringify(result).includes("BA1234567"), false);
    } finally {
      await close();
    }
  },
);

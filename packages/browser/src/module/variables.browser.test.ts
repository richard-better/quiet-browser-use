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
    owner: s.owner,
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
      await run.setVariables({ phone: { value: PHONE }, code: { value: "4821" } });
      const opened = await suite.open(run, "/ticket-form");
      const tab = suite.tab(opened);
      const typed = await run.execute("browser_batch", {
        tab,
        actions: [
          { type: "fill", target: suite.ref(opened, "Title"), text: "%code%" },
          // A key typed after the value joins it to another character in the field.
          { type: "press", target: suite.ref(opened, "Title"), key: "7" },
          { type: "fill", target: suite.ref(opened, "Message"), text: "%phone%" },
        ],
      });
      assert.equal(typed.status, "succeeded", typed.message);
      const read = await run.execute("browser_observe", { tab, full: true });
      assert.equal(read.status, "succeeded");
      assert.match(read.observation!.text, /textbox "Title".*: "\[redacted\]7"/);
      assert.match(read.observation!.text, /textbox "Message".*: "\[redacted\]"/);
      const facade = await run.execute("browser_run", {
        tab,
        code: "return [await page.getByLabel('Title').inputValue(), await page.getByLabel('Message').inputValue()];",
      });
      assert.equal(facade.status, "succeeded", facade.message);
      const submitted = await run.execute("browser_act", {
        tab,
        action: { type: "click", target: suite.ref(read, "Submit ticket") },
      });
      assert.equal(submitted.status, "succeeded", submitted.message);
      assert.deepEqual(suite.fixture.submissions.at(-1), {
        title: "48217",
        category: "general",
        message: PHONE,
      });
      // A failure would save evidence of the tab; none is kept once the task holds a secret.
      const failed = await run.execute("browser_act", {
        tab,
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.equal(failed.artifacts?.length ?? 0, 0);
      for (const result of [opened, typed, read, facade, submitted, failed]) {
        assert.equal(JSON.stringify(result).includes(PHONE), false);
        assert.equal(JSON.stringify(result).includes("4821"), false);
      }
    } finally {
      await close();
    }
  },
);

test(
  "a fill that names an unknown variable, or writes text around one, fails and types nothing",
  { timeout: 20_000 },
  async () => {
    const { run, close } = await serviceRun();
    try {
      await run.setVariables({ phone: { value: PHONE } });
      const opened = await suite.open(run, "/ticket-form");
      const tab = suite.tab(opened);
      const message = suite.ref(opened, "Message");
      const unknown = await run.execute("browser_act", {
        tab,
        action: { type: "fill", target: message, text: "%mobile%" },
      });
      assert.equal(unknown.status, "failed");
      assert.match(unknown.message!, /No variable is named %mobile%.*%phone%/);
      for (const text of ["Call me on %phone%", "+%phone%", "%phone%%phone%"]) {
        const mixed = await run.execute("browser_act", {
          tab,
          action: { type: "fill", target: message, text },
        });
        assert.equal(mixed.status, "failed", text);
        assert.match(
          mixed.message!,
          /A variable fills its field alone: write exactly one of %phone%/,
        );
      }
      const facade = await run.execute("browser_run", {
        tab,
        code: "return await page.getByLabel('Message').inputValue();",
      });
      assert.equal(facade.status, "succeeded", facade.message);
      assert.equal(facade.code?.output, "");
    } finally {
      await close();
    }
  },
);

test(
  "a value bound to its site is refused on another, and in another site's frame inside it",
  { timeout: 20_000 },
  async () => {
    const { run, owner, close } = await serviceRun();
    const port = new URL(suite.fixture.origin).port;
    // The same server under another name is another origin.
    const framed = `http://localhost:${port}/variables-inner`;
    try {
      await owner.route(`${suite.fixture.origin}/variables-outer`, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><title>Outer</title><label>Phone<input></label><iframe title="Embedded" src="${framed}"></iframe>`,
        }),
      );
      await owner.route(framed, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><label>Embedded phone<input></label>",
        }),
      );
      await run.setVariables({
        phone: { value: PHONE, origins: [suite.fixture.origin] },
        passport: { value: "BA1234567", origins: ["https://passports.example"] },
      });
      const opened = await suite.open(run, "/variables-outer");
      const tab = suite.tab(opened);
      const elsewhere = await run.execute("browser_act", {
        tab,
        action: { type: "fill", target: suite.ref(opened, "Phone"), text: "%passport%" },
      });
      assert.equal(elsewhere.status, "failed");
      assert.match(
        elsewhere.message!,
        /%passport% may not be typed into a page or frame on http:\/\/127\.0\.0\.1:\d+; nothing was typed/,
      );
      const inFrame = await run.execute("browser_act", {
        tab,
        action: { type: "fill", target: suite.ref(opened, "Embedded phone"), text: "%phone%" },
      });
      assert.equal(inFrame.status, "failed");
      assert.match(
        inFrame.message!,
        /%phone% may not be typed into a page or frame on http:\/\/localhost:\d+; nothing was typed/,
      );
      const page = owner.pages().find((candidate) => candidate.url().endsWith("/variables-outer"))!;
      assert.equal(await page.frameLocator("iframe").getByLabel("Embedded phone").inputValue(), "");
      const allowed = await run.execute("browser_act", {
        tab,
        action: { type: "fill", target: suite.ref(opened, "Phone"), text: "%phone%" },
      });
      assert.equal(allowed.status, "succeeded", allowed.message);
      assert.equal(await page.getByLabel("Phone", { exact: true }).inputValue(), PHONE);
      for (const result of [opened, elsewhere, inFrame, allowed]) {
        assert.equal(JSON.stringify(result).includes("BA1234567"), false);
        assert.equal(JSON.stringify(result).includes(PHONE), false);
      }
    } finally {
      await close();
    }
  },
);

test("a variable's value of fewer than 4 characters is refused", { timeout: 20_000 }, async () => {
  const { run, close } = await serviceRun();
  try {
    await assert.rejects(run.setVariables({ pin: { value: "123" } }), /Browser request failed/);
  } finally {
    await close();
  }
});

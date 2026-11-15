import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModuleTests } from "../testing/module-tests";

const suite = browserModuleTests();

test(
  "another tab's credential registration revokes retained facade output before publication",
  { timeout: 15_000 },
  async () => {
    const s = await suite.setup({ humanInput: false });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let running: ReturnType<typeof s.a.execute> | undefined;
    try {
      const opened = await suite.open(s.a, "/controls");
      const id = suite.tab(opened);
      const page = s.owner.pages()[0]!;
      await page.setContent('<p id="old-value">4242 4242 4242 4242</p>');
      const payment = await suite.open(s.a, "/payment");
      const destination = suite.fixture.origin + "/credential-race-gate";
      await page.route(destination, async (route) => {
        entered.resolve();
        await release.promise;
        await route.fulfill({ contentType: "text/html", body: "<h1>Navigation finished</h1>" });
      });
      running = s.a.execute("browser_run", {
        tab: id,
        code: `const retained=await page.locator('#old-value').textContent();try{await page.goto(${JSON.stringify(destination)})}catch{}return retained;`,
      });
      await entered.promise;
      await s.module.fillPaymentCredential(s.taskId, suite.tab(payment), suite.fixture.origin, {
        type: "card",
        number: "4242424242424242",
        cvc: "123",
        exp_month: 12,
        exp_year: 2029,
      });
      release.resolve();
      const result = await running;
      assert.equal(JSON.stringify(result).includes("4242 4242 4242 4242"), false);
      assert.equal(result.code, undefined);
      assert.match(result.message!, /Credential policy changed/);
      assert.equal(await page.title(), "");
      assert.equal(await page.locator("h1").textContent(), "Navigation finished");
      const failed = await s.a.execute("browser_act", {
        tab: suite.tab(payment),
        action: { type: "click", target: "stale-ref" },
      });
      assert.equal(failed.status, "failed");
      assert.match(failed.message!, /Browser evidence is unavailable after credential entry/);
    } finally {
      release.resolve();
      await running?.catch(() => {});
      await s.module.dispose(s.taskId);
      await s.close();
    }
  },
);

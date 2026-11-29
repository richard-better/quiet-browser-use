import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, type Page } from "patchright";
import { pageSnapshot } from "./aria-observation";
import { detectVerification } from "./verification";

const WALL_URL = "https://www.skyscanner.test/sttc/px/captcha-v2/index.html?url=Lw==";

/** A PerimeterX wall as Skyscanner serves it: its buttons live in a script-filled blank iframe. */
function wallPage(buttons: string) {
  return `<!doctype html><html><body>
    <h1>Are you a person or a robot?</h1>
    <iframe id="challenge"></iframe>
    <iframe src="https://js.px-cloud.net/?t=1"></iframe>
    <script>
      document.getElementById("challenge").contentDocument.body.innerHTML = ${JSON.stringify(buttons)};
    </script>
  </body></html>`;
}

async function withWall(buttons: string, check: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  try {
    const page = await browser.newPage();
    await page.route("https://js.px-cloud.net/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "" }),
    );
    await page.route(WALL_URL, (route) =>
      route.fulfill({ contentType: "text/html", body: wallPage(buttons) }),
    );
    await page.goto(WALL_URL);
    await check(page);
  } finally {
    await browser.close();
  }
}

test("a PerimeterX wall with an accessible challenge says to click it, and shows it with a ref", async () => {
  await withWall(
    '<a role="button" tabindex="0" aria-label="Accessible challenge">i</a><div role="button">Press &amp; Hold</div>',
    async (page) => {
      const { lines } = await detectVerification(page);
      assert.match(lines.join("\n"), /Click its "Accessible challenge" button once/);
      assert.match(await pageSnapshot(page), /button "Accessible challenge" \[ref=f\d+e\d+\]/);
    },
  );
});

test("a PerimeterX wall with only Press & Hold says to hand the tab over", async () => {
  await withWall('<div role="button">Press &amp; Hold</div>', async (page) => {
    const { lines } = await detectVerification(page);
    assert.match(lines.join("\n"), /hand the tab to the owner with page_handoff/);
  });
});

test("challenge classification distinguishes passive checks, interactive widgets and blocks", async () => {
  const { classifyChallenge, waitOutInterstitial } = await import("./verification");
  await withWall("", async (page) => {
    await page.goto("about:blank");
    await page.setContent("<title>Just a moment</title><p>Checking your browser</p>");
    assert.equal(await classifyChallenge(page, 503), "interstitial");
    const began = performance.now();
    await waitOutInterstitial(page, 503, 30, () => {});
    assert.ok(performance.now() - began < 1500, "a passive check has a bounded wait");
    await page.setContent(
      "<title>Human verification</title><h1>Verify you are human</h1><button>Verify</button>",
    );
    assert.equal(await classifyChallenge(page), "interactive");
    await page.setContent("<h1>Access denied</h1>");
    assert.equal(await classifyChallenge(page, 403), "blocked");
    await page.setContent("<p>A guide to captcha widgets</p>");
    assert.equal(await classifyChallenge(page), undefined);
    // An ordinary page that talks about walls, or names a blockage, is none.
    await page.setContent(
      "<title>Fixing access errors</title><h1>Access denied?</h1><p>If a site asks you to verify you are human, wait.</p>",
    );
    assert.equal(await classifyChallenge(page, 200), undefined);
    await page.setContent("<title>Blocked drains? Call us</title><h1>Plumbing</h1>");
    assert.equal(await classifyChallenge(page, 200), undefined);
  });
});

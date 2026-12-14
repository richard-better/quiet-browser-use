import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "../index";
import { createBrowserFixture } from "../../testing/fixture";
import { testSessions } from "../../testing/sessions";

let browser: Browser;
let fixture: Awaited<ReturnType<typeof createBrowserFixture>>;
let directory: string;
before(async () => {
  browser = await chromium.launch({
    channel: "chromium",
    headless: process.env.QUIET_TEST_HEADED !== "1",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  fixture = await createBrowserFixture();
  directory = await mkdtemp(join(tmpdir(), "quiet-aria-glyphs-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function observe(html: string) {
  const context = await browser.newContext();
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 1000,
    onHandoff: async () => {},
  });
  const capability = module.bind(crypto.randomUUID(), ["owner"]);
  const opened = await capability.execute("browser_open", {
    url: fixture.origin,
    identity: "owner",
  });
  assert.equal(opened.status, "succeeded");
  const page = context.pages()[0]!;
  await page.setContent(html);
  const observed = await capability.execute("browser_observe", { tab: opened.tab! });
  assert.equal(observed.status, "succeeded", observed.message);
  return {
    capability,
    page,
    tab: opened.tab!,
    observation: observed.observation!,
    async close() {
      await module.close();
      await context.close();
    },
  };
}

// An icon font draws a glyph from Unicode's private use area before a button's and a link's
// text, and a custom listbox's option starts with one.
const page = `<style>i{font-style:normal}</style><output></output>
<button onclick="document.querySelector('output').textContent='cart'"><i>\uf07a</i> Cart</button>
<a href="#" onclick="document.querySelector('output').textContent='next';return false">Next <i>\ue5cc</i></a>
<div role="listbox" aria-label="Trip"><div role="option" onclick="document.querySelector('output').textContent='round'">\ue001Round trip</div></div>
<p>Total:\u00a0$12</p>`;

test("icon-font glyphs leave the snapshot, and an element is still checked against what was shown", async () => {
  const s = await observe(page);
  try {
    const text = s.observation.text;
    assert.doesNotMatch(text, /\p{Co}/u);
    assert.match(text, /button "Cart" \[ref=/);
    assert.match(text, /link "Next" \[ref=/);
    assert.match(text, /option "Round trip" \[ref=/);
    assert.match(text, /Total: \$12/);
    const cart = s.observation.elements.find((element) => element.name === "Cart")!;
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: cart.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "cart");
    const named = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", named: { role: "link", name: "Next" } },
        { type: "click", named: { role: "option", name: "Round trip", exact: true } },
      ],
    });
    assert.equal(named.status, "succeeded", named.message);
    assert.equal(await s.page.locator("output").textContent(), "round");
  } finally {
    await s.close();
  }
});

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
  directory = await mkdtemp(join(tmpdir(), "quiet-aria-hints-"));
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

// An editor's toolbar of icon-only buttons, each drawn a different way, and a shop's grid whose
// cards each end in the same "Add to cart" button.
const HINT_FIXTURE = `<output></output>
<div role="toolbar" aria-label="Formatting">
  <button onclick="document.querySelector('output').textContent='bold'"><svg class="lucide lucide-bold" width="16" height="16"></svg></button>
  <button onclick="document.querySelector('output').textContent='trash'"><i class="fa-solid fa-trash fa-fw"></i></button>
  <button><svg width="16" height="16"><use href="#icon-copy"></use></svg></button>
  <button><img src="/static/icons/undo.svg" alt="" width="16" height="16"></button>
  <button data-testid="redo-button"></button>
  <button id=":r3:"></button>
</div>
<ul class="grid">
  <li class="card"><h3>Blue mug</h3><span>$12.00</span><button onclick="document.querySelector('output').textContent='blue'">Add to cart</button></li>
  <li class="card"><h3>Red mug</h3><span>$14.00</span><button onclick="document.querySelector('output').textContent='red'">Add to cart</button></li>
  <li class="card"><h3>Green mug</h3><span>$9.00</span><button>Add to cart</button></li>
  <li class="card"><h3>Stoneware dinner plate, set of four, hand glazed in Portugal - white</h3><button>Add to cart</button></li>
  <li class="card"><h3>Stoneware dinner plate, set of four, hand glazed in Portugal - black</h3><button>Add to cart</button></li>
</ul>
<button>Checkout</button>`;

test("unnamed and same-named controls carry a hint that tells them apart", async () => {
  const s = await observe(HINT_FIXTURE);
  try {
    const text = s.observation.text;
    const lines = text.split("\n").filter((line) => /- button/.test(line));
    const hint = (line: string) => /\[hint="((?:[^"\\]|\\.)*)"\]/.exec(line)?.[1];
    assert.deepEqual(lines.slice(0, 6).map(hint), [
      "icon:bold",
      "icon:trash",
      "icon:copy",
      "img:undo",
      "testid:redo-button",
      undefined,
    ]);
    const carts = lines.filter((line) => line.includes('"Add to cart"')).map(hint);
    assert.equal(carts.length, 5);
    assert.equal(new Set(carts).size, 5, carts.join("\n"));
    assert.match(carts[0]!, /^in:Blue mug \$12\.00$/);
    // Rows that begin alike show where they differ.
    assert.match(carts[3]!, /white/);
    assert.match(carts[4]!, /black/);
    // A control named once on the page needs nothing more.
    assert.equal(hint(lines.find((line) => line.includes('"Checkout"'))!), undefined);

    // The hint is not the element's name, so a name still matches the real one.
    const same = s.observation.elements.filter((element) => element.name === "Add to cart");
    assert.equal(same.length, 5);
    const named = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [{ type: "click", named: { role: "button", name: "Add to cart" } }],
    });
    assert.equal(named.status, "failed");
    assert.match(named.message!, /5 elements match button "Add to cart"/);
    const red = lines.find((line) => line.includes("in:Red mug"))!;
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: /\[ref=([^\]]+)\]/.exec(red)![1]! },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "red");
    const trash = lines.find((line) => line.includes("icon:trash"))!;
    const icon = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: /\[ref=([^\]]+)\]/.exec(trash)![1]! },
    });
    assert.equal(icon.status, "succeeded", icon.message);
    assert.equal(await s.page.locator("output").textContent(), "trash");
  } finally {
    await s.close();
  }
});

test("ref-like text in a control name does not hide its hint or destination", async () => {
  const s = await observe(`
    <a role="button" data-testid="first-item" href="/first">View [ref=example]</a>
    <a role="button" data-testid="second-item" href="/second">View [ref=example]</a>`);
  try {
    assert.match(s.observation.text, /\[hint="testid:first-item"\]/);
    assert.match(s.observation.text, /\[hint="testid:second-item"\]/);
    const full = await s.capability.execute("browser_observe", { tab: s.tab, full: true });
    assert.match(full.observation!.text, /\[hint="testid:second-item"\].*\n +- \/url: "\/second"/);
  } finally {
    await s.close();
  }
});

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "patchright";
import { pageSnapshot } from "./observation/aria-observation";
import { keepObservedElements, observedElement } from "./observation/observed-elements";

let browser: Browser;
before(async () => {
  browser = await chromium.launch({
    channel: "chromium",
    headless: process.env.QUIET_TEST_HEADED !== "1",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
});
after(async () => {
  await browser?.close();
});

async function observed(html: string) {
  const page = await browser.newPage();
  await page.setContent(html);
  const snapshot = await pageSnapshot(page);
  await keepObservedElements(page);
  const ref = (name: string) => {
    const found = new RegExp(`"${name}".*\\[ref=([^\\]]+)\\]`).exec(snapshot)?.[1];
    assert.ok(found, `No ref for ${name} in:\n${snapshot}`);
    return found;
  };
  return { page, ref };
}

test("a ref still names its element after the page is read again and its name has changed", async () => {
  const { page, ref } = await observed(
    `<button id="a">First</button><button id="b">Second</button>`,
  );
  const second = ref("Second");
  await page.locator("#b").evaluate((node) => (node.textContent = "Renamed"));
  await pageSnapshot(page);
  const element = await observedElement(page, second);
  assert.equal(await element?.getAttribute("id"), "b");
  await page.close();
});

test("a ref does not name an element that left the page, and an unknown ref names nothing", async () => {
  const { page, ref } = await observed(`<button id="a">First</button>`);
  const first = ref("First");
  await page.locator("#a").evaluate((node) => node.remove());
  assert.equal(await observedElement(page, first), null);
  assert.equal(await observedElement(page, "e9999"), null);
  await page.close();
});

test("elements that left the page are dropped from the record by the next observation", async () => {
  const { page, ref } = await observed(
    `<button id="a">First</button><button id="b">Second</button>`,
  );
  const size = () =>
    page.locator(":root").evaluate(() => globalThis.__quietObservedElements?.size ?? 0);
  const before = await size();
  await page.locator("#a").evaluate((node) => node.remove());
  await pageSnapshot(page);
  await keepObservedElements(page);
  assert.ok((await size()) < before);
  assert.ok(ref("Second"));
  await page.close();
});

test("fetching refs holds one handle per fetch, not one per ref of the page", async () => {
  const refs = 2000;
  const { page, ref } = await observed(
    `<style>button{display:inline-block;width:1px;height:1px;padding:0;border:0}</style>${Array.from({ length: refs }, (_, at) => `<button>Item ${at}</button>`).join("")}`,
  );
  const started = Date.now();
  const element = await observedElement(page, ref("Item 1999"));
  assert.equal(await element?.textContent(), "Item 1999");
  assert.ok(Date.now() - started < 1000, `a fetch took ${Date.now() - started} ms`);
  await page.close();
});

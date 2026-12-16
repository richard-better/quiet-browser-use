import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "./index";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

let browser: Browser;
let fixture: Awaited<ReturnType<typeof createBrowserFixture>>;
let directory: string;
before(async () => {
  browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  fixture = await createBrowserFixture();
  directory = await mkdtemp(join(tmpdir(), "quiet-effect-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function setup(html: string, timeoutMs = 1500) {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs,
    humanInput: false,
    onHandoff: async () => {},
  });
  const task = crypto.randomUUID();
  const capability = module.bind(task, ["owner"]);
  const opened = await capability.execute("browser_open", {
    url: fixture.origin,
    identity: "owner",
  });
  assert.equal(opened.status, "succeeded");
  const page = context.pages()[0]!;
  await page.setContent(html);
  return {
    capability,
    page,
    tab: opened.tab!,
    task,
    module,
    close: async () => {
      await module.close();
      await context.close();
    },
  };
}

/** The ref on the first snapshot line matching `line`. */
function refAt(text: string, line: RegExp) {
  const ref = /\[ref=([^\]]+)\]/.exec(text.split("\n").find((item) => line.test(item)) ?? "")?.[1];
  assert.ok(ref, `No ref on a line matching ${line} in:\n${text}`);
  return ref;
}

test("a wait for text ends early on a page that stopped changing without it", async () => {
  const s = await setup("<h1>Results</h1><p>Three flights found.</p>");
  try {
    const started = performance.now();
    const waited = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "wait", text: "Best departing flights", timeoutMs: 30_000 },
    });
    assert.equal(waited.status, "failed");
    assert.match(waited.message!, /did not appear, and the page has not changed for 5 s/);
    assert.ok(performance.now() - started < 10_000);
  } finally {
    await s.close();
  }
});

test("a wait for text to go ends early on a page that stopped changing with it shown", async () => {
  const s = await setup('<h1>Results</h1><div role="status">Loading results</div>');
  try {
    const started = performance.now();
    const waited = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "wait", text: "Loading results", gone: true, timeoutMs: 30_000 },
    });
    assert.equal(waited.status, "failed");
    assert.match(waited.message!, /is still shown, and the page has not changed for 5 s/);
    assert.ok(performance.now() - started < 10_000);
  } finally {
    await s.close();
  }
});

test("a wait for text to go is over when the text is drawn fully transparent", async () => {
  const s = await setup(
    '<h1>Results</h1><div role="progressbar" style="opacity:0"><div>Loading results</div></div>',
  );
  try {
    const started = performance.now();
    const waited = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "wait", text: "Loading results", gone: true, timeoutMs: 30_000 },
    });
    assert.equal(waited.status, "succeeded", waited.message);
    assert.ok(performance.now() - started < 3_000);
  } finally {
    await s.close();
  }
});

test("a wait for text keeps waiting while the request that brings it is pending", async () => {
  const s = await setup(
    "<output></output><script>fetch('/slow-receipt').then((r) => r.text()).then((t) => { document.querySelector('output').textContent = t; })</script>",
  );
  try {
    const waited = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "wait", text: "REF-711", timeoutMs: 30_000 },
    });
    assert.equal(waited.status, "succeeded", waited.message);
  } finally {
    await s.close();
  }
});

test("a wait for several texts ends at the first shown, in a frame attached during the wait", async () => {
  const s = await setup("<h1>Checkout</h1>");
  try {
    const act = (action: Record<string, string | boolean | number | string[]>) =>
      s.capability.execute("browser_act", { tab: s.tab, action });
    // A frame from another site, attached after the wait starts, shows one of the texts.
    const other = fixture.origin.replace("127.0.0.1", "localhost");
    await s.page.evaluate((src) => {
      setTimeout(() => {
        const frame = document.createElement("iframe");
        frame.src = src;
        document.body.append(frame);
      }, 200);
    }, `${other}/help`);
    const waited = await act({
      type: "wait",
      text: ["Order confirmed", "Invoice help"],
      timeoutMs: 5_000,
    });
    assert.equal(waited.status, "succeeded", waited.message);
    assert.match(waited.message!, /Text "Invoice help" appeared/);
    const failed = await act({ type: "wait", text: ["Paid", "Declined"], timeoutMs: 30 });
    assert.equal(failed.status, "failed");
    assert.match(failed.message!, /None of the texts "Paid" or "Declined" appeared within 0.03 s/);
    assert.equal(
      (await act({ type: "wait", text: ["Paid", "Declined"], gone: true })).status,
      "succeeded",
    );
    assert.equal((await act({ type: "wait", text: Array(6).fill("Paid") })).status, "failed");
  } finally {
    await s.close();
  }
});

test("waits cover text disappearance, URL glob and regex, element state, settle and timeout", async () => {
  const s = await setup(
    '<p id="loading">Loading</p><button disabled>Continue</button><input type="checkbox" aria-label="Ready">',
  );
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const button = refAt(seen.observation!.text, /button "Continue"/);
    const checkbox = refAt(seen.observation!.text, /checkbox "Ready"/);
    const act = (action: Record<string, string | boolean | number>) =>
      s.capability.execute("browser_act", { tab: s.tab, action });
    await s.page.evaluate(() => {
      setTimeout(() => document.querySelector("button")!.removeAttribute("disabled"), 100);
    });
    assert.equal(
      (await act({ type: "wait", target: button, state: "enabled" })).status,
      "succeeded",
    );
    await s.page.evaluate(() => {
      setTimeout(() => document.querySelector("#loading")!.remove(), 100);
    });
    assert.equal((await act({ type: "wait", text: "Loading", gone: true })).status, "succeeded");
    await s.page.evaluate(() => {
      setTimeout(() => {
        (document.querySelector("input") as HTMLInputElement).checked = true;
      }, 100);
    });
    assert.equal(
      (await act({ type: "wait", target: checkbox, state: "checked" })).status,
      "succeeded",
    );
    await s.page.evaluate(() => {
      setTimeout(() => {
        document.querySelector("button")!.style.display = "none";
      }, 100);
    });
    assert.equal(
      (await act({ type: "wait", target: button, state: "hidden" })).status,
      "succeeded",
    );
    await s.page.evaluate(() => {
      document.querySelector("button")!.style.display = "";
    });
    const visible = await s.capability.execute("browser_observe", { tab: s.tab });
    const freshButton = refAt(visible.observation!.text, /button "Continue"/);
    await s.page.evaluate(() => {
      document.querySelector("button")!.style.display = "none";
      setTimeout(() => {
        document.querySelector("button")!.style.display = "";
      }, 100);
    });
    const appeared = await act({ type: "wait", target: freshButton, state: "visible" });
    assert.equal(appeared.status, "succeeded", appeared.message);
    assert.equal((await act({ type: "wait", text: "Continue" })).status, "succeeded");
    await s.page.evaluate(() => history.pushState({}, "", "/done"));
    assert.equal((await act({ type: "wait", url: "**/done" })).status, "succeeded");
    assert.equal((await act({ type: "wait", url: "/done$", urlRegex: true })).status, "succeeded");
    assert.equal((await act({ type: "wait", settle: true, timeoutMs: 1500 })).status, "succeeded");
    assert.equal((await act({ type: "wait", text: "Loading", gone: true })).status, "succeeded");
    const failed = await act({ type: "wait", text: "Never appears", timeoutMs: 30 });
    assert.equal(failed.status, "failed");
    assert.match(failed.message!, /"Never appears" did not appear within 0.03 s/);
    assert.equal((await act({ type: "wait", url: "[", urlRegex: true })).status, "failed");
    assert.equal((await act({ type: "wait" })).status, "failed");
  } finally {
    await s.close();
  }
});

test("scroll reports page and region geometry, including the end", async () => {
  const s = await setup(
    '<div role="region" aria-label="Items" style="height:100px;overflow:auto"><div style="height:1000px">Items</div></div><div style="height:3000px">Long page</div>',
  );
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const region = refAt(seen.observation!.text, /region "Items"/);
    const scroll = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "scroll", target: region, direction: "down", pixels: 5000 },
    });
    assert.deepEqual(scroll.scroll, {
      scrollY: 900,
      scrollHeight: 1000,
      viewportHeight: 100,
      atBottom: true,
    });
    const page = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "scroll", direction: "down", pixels: 5000 },
    });
    assert.equal(page.scroll?.atBottom, true);
    assert.ok(page.scroll!.scrollY > 0);
    const batch = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "scroll", direction: "up", pixels: 5000 },
        { type: "wait", settle: true },
      ],
    });
    assert.equal(batch.status, "succeeded", batch.message);
    assert.equal(batch.batch?.steps[0]?.scroll?.scrollY, 0);
    assert.equal(batch.batch?.steps[0]?.scroll?.atBottom, false);
  } finally {
    await s.close();
  }
});

test("native selection lists values on a miss and accepts labels", async () => {
  const s = await setup(
    '<select aria-label="Country"><option value="fr">France</option><option value="hu">Hungary</option></select>',
  );
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const select = refAt(seen.observation!.text, /combobox "Country"/);
    const failed = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "select", target: select, values: ["Missing"] },
    });
    assert.equal(failed.status, "failed");
    assert.match(failed.message!, /France.*fr.*Hungary.*hu/);
    const next = await s.capability.execute("browser_observe", { tab: s.tab });
    const chosen = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "select",
        target: refAt(next.observation!.text, /combobox "Country"/),
        values: ["Hungary"],
      },
    });
    assert.equal(chosen.status, "succeeded");
    assert.equal(await s.page.locator("select").inputValue(), "hu");
  } finally {
    await s.close();
  }
});

test("native selection forgives case, spacing and a unique prefix but refuses a shared one", async () => {
  const s = await setup(
    '<select aria-label="Country"><option value="hu">Hungary</option><option value="us">United States of America</option><option value="uk">United Kingdom</option></select>',
  );
  const choose = async (value: string) => {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    return await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "select",
        target: refAt(seen.observation!.text, /combobox "Country"/),
        values: [value],
      },
    });
  };
  try {
    const prefixed = await choose("united  states");
    assert.equal(prefixed.status, "succeeded", prefixed.message);
    assert.equal(await s.page.locator("select").inputValue(), "us");
    const shared = await choose("United");
    assert.equal(shared.status, "failed");
    assert.match(shared.message!, /several options.*United States of America.*United Kingdom/);
    assert.equal(await s.page.locator("select").inputValue(), "us");
    const cased = await choose("HUNGARY");
    assert.equal(cased.status, "succeeded", cased.message);
    assert.equal(await s.page.locator("select").inputValue(), "hu");
  } finally {
    await s.close();
  }
});

const POINTER_BOARD = `<div style="display:flex;gap:40px">
  <div role="button" aria-label="Card A" style="width:80px;height:40px;background:#ccc"
    onpointerdown="window.dragging='Card A'">Card A</div>
  <div role="group" aria-label="Todo" style="width:120px;height:120px;border:1px solid"
    onpointerup="if(window.dragging)document.querySelector('output').textContent=window.dragging+' in Todo'">Todo</div>
  <div role="group" aria-label="Done" style="width:120px;height:120px;border:1px solid"
    onpointerup="if(window.dragging)document.querySelector('output').textContent=window.dragging+' in Done'">Done</div>
</div><output>Waiting</output>`;

test("drag presses on one ref and releases on another", async () => {
  const s = await setup(POINTER_BOARD);
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const card = refAt(seen.observation!.text, /button "Card A"/);
    const done = refAt(seen.observation!.text, /group "Done"/);
    const self = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "drag", target: card, to: card },
    });
    assert.equal(self.status, "failed");
    const dragged = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "drag", target: card, to: done },
    });
    assert.equal(dragged.status, "succeeded", dragged.message);
    assert.equal(await s.page.locator("output").textContent(), "Card A in Done");
  } finally {
    await s.close();
  }
});

test("drag drops through native drag and drop", async () => {
  const s = await setup(
    `<div draggable="true" role="button" aria-label="Report.pdf" ondragstart="event.dataTransfer.setData('text/plain','Report.pdf')">Report.pdf</div>
     <div role="group" aria-label="Archive" style="margin-top:80px;width:200px;height:100px;border:1px solid"
       ondragover="event.preventDefault()" ondrop="event.preventDefault();document.querySelector('output').textContent='Archived '+event.dataTransfer.getData('text/plain')">Archive</div>
     <output>Waiting</output>`,
  );
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const dragged = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "drag",
        target: refAt(seen.observation!.text, /button "Report.pdf"/),
        to: refAt(seen.observation!.text, /group "Archive"/),
      },
    });
    assert.equal(dragged.status, "succeeded", dragged.message);
    assert.equal(await s.page.locator("output").textContent(), "Archived Report.pdf");
  } finally {
    await s.close();
  }
});

test("drag refuses a drop ref that no longer names what was observed", async () => {
  const s = await setup(POINTER_BOARD);
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const card = refAt(seen.observation!.text, /button "Card A"/);
    const done = refAt(seen.observation!.text, /group "Done"/);
    await s.page.locator('[aria-label="Done"]').evaluate((node) => {
      node.setAttribute("aria-label", "Delete forever");
    });
    const dragged = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "drag", target: card, to: done },
    });
    assert.equal(dragged.status, "failed");
    assert.equal(dragged.failureCode, "stale_target");
    assert.match(dragged.message!, /Target changed since it was observed/);
    assert.equal(await s.page.locator("output").textContent(), "Waiting");
  } finally {
    await s.close();
  }
});

/** A press-and-hold check that passes only when the button stays down for 2 s. */
const HOLD_BUTTON = `<button style="width:160px;height:60px"
  onpointerdown="this.dataset.down=performance.now()"
  onpointerup="const held=performance.now()-Number(this.dataset.down);document.querySelector('output').textContent=held>=2000?'Verified':'Too short'">Press &amp; Hold</button><output>Waiting</output>`;

test("a click with holdMs keeps the button down long enough for a press-and-hold check", async () => {
  const s = await setup(HOLD_BUTTON, 5000);
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const button = refAt(seen.observation!.text, /button "Press & Hold"/);
    const quick = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: button },
    });
    assert.equal(quick.status, "succeeded", quick.message);
    assert.equal(await s.page.locator("output").textContent(), "Too short");
    const next = await s.capability.execute("browser_observe", { tab: s.tab });
    const held = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "click",
        target: refAt(next.observation!.text, /button "Press & Hold"/),
        holdMs: 2200,
      },
    });
    assert.equal(held.status, "succeeded", held.message);
    assert.equal(await s.page.locator("output").textContent(), "Verified");
  } finally {
    await s.close();
  }
});

test("a visual click with holdMs holds at the point, and a cancelled hold lets go early", async () => {
  const s = await setup(HOLD_BUTTON, 5000);
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true });
    const held = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "visual_click",
        screenshot: seen.observation!.screenshot!.id,
        x: 40,
        y: 30,
        holdMs: 2200,
      },
    });
    assert.equal(held.status, "succeeded", held.message);
    assert.equal(await s.page.locator("output").textContent(), "Verified");
    const again = await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 300);
    const started = performance.now();
    const cancelled = await s.capability.execute(
      "browser_act",
      {
        tab: s.tab,
        action: {
          type: "visual_click",
          screenshot: again.observation!.screenshot!.id,
          x: 40,
          y: 30,
          holdMs: 15_000,
        },
      },
      cancel.signal,
    );
    assert.ok(performance.now() - started < 5000, "the hold ended soon after the cancel");
    assert.notEqual(cancelled.status, "succeeded");
    assert.equal(await s.page.locator("output").textContent(), "Too short");
  } finally {
    await s.close();
  }
});

test("upload can click a chooser button and still fill a file input directly", async () => {
  const s = await setup(
    '<button onclick="document.querySelector(\'input\').click()">Attach</button><input type="file" aria-label="File">',
  );
  try {
    const artifact = await s.module.importArtifact(s.task, {
      id: crypto.randomUUID(),
      name: "hello.txt",
      bytes: Buffer.from("hello"),
    });
    for (const pattern of [/button "Attach"/, /button "File"/]) {
      const seen = await s.capability.execute("browser_observe", { tab: s.tab });
      const target = refAt(seen.observation!.text, pattern);
      const result = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "upload", target, artifact: artifact.id },
      });
      assert.equal(result.status, "succeeded", result.message);
      assert.equal(
        await s.page
          .locator("input")
          .evaluate((node) => (node as HTMLInputElement).files?.[0]?.name),
        "hello.txt",
      );
    }
  } finally {
    await s.close();
  }
});

test("navigation reports HTTP status and waits out passive challenges", async () => {
  const s = await setup("<p>Start</p>");
  try {
    await s.page.route("**/passive", (route) =>
      route.fulfill({
        status: 503,
        contentType: "text/html",
        body: '<title>Just a moment</title><p>Checking your browser</p><script>setTimeout(()=>{document.title="Ready";document.body.innerHTML="<h1>Ready now</h1>"},200)</script>',
      }),
    );
    const ready = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "navigate", url: `${fixture.origin}/passive` },
    });
    assert.equal(ready.httpStatus, 503);
    assert.equal(ready.challenge, undefined);
    assert.match(ready.observation!.text, /Ready now/);
    await s.page.route("**/blocked", (route) =>
      route.fulfill({ status: 403, contentType: "text/html", body: "<h1>Access denied</h1>" }),
    );
    const blocked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "navigate", url: `${fixture.origin}/blocked` },
    });
    assert.equal(blocked.httpStatus, 403);
    assert.equal(blocked.challenge, "blocked");
    await s.page.route("**/interactive", (route) =>
      route.fulfill({
        status: 403,
        contentType: "text/html",
        body: "<h1>Verify you are human</h1><button>Verify</button>",
      }),
    );
    const interactive = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "navigate", url: `${fixture.origin}/interactive` },
    });
    assert.equal(interactive.challenge, "interactive");
    assert.match(interactive.observation!.text, /button "Verify" \[ref=/);
  } finally {
    await s.close();
  }
});

test("missing refs suggest current targets without changing the failure code", async () => {
  const s = await setup("<button>Save changes</button>");
  try {
    const seen = await s.capability.execute("browser_observe", { tab: s.tab });
    const ref = refAt(seen.observation!.text, /button "Save changes"/);
    const missing = ref.replace(/e[0-9]+$/, "e9999");
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: missing },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.failureCode, "stale_target");
    assert.ok(result.message?.includes(`Save changes" [ref=${ref}]`), result.message);
  } finally {
    await s.close();
  }
});

test("visible text ends a wait without another network quiet window", async () => {
  const s = await setup(
    "<output></output><script>fetch('/slow-receipt');setTimeout(()=>document.querySelector('output').textContent='Ready now',50)</script>",
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "wait", text: "Ready now" },
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.match(result.observation!.text, /Ready now/);
    assert.equal(
      result.timing!.spans.some((span) => span.stage === "settle"),
      false,
    );
  } finally {
    await s.close();
  }
});

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "./index";
import { openCapabilitySession } from "@quietlabs/browser-actions";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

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
  directory = await mkdtemp(join(tmpdir(), "quiet-batch-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function setup(html: string, humanInput?: boolean) {
  const context = await browser.newContext();
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 1000,
    humanInput,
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
  const observed = await capability.execute("browser_observe", { tab: opened.tab! });
  assert.equal(observed.status, "succeeded");
  return {
    capability,
    page,
    module,
    task,
    tab: opened.tab!,
    ref(name: string) {
      const element = observed.observation!.elements.find((item) => item.name === name);
      assert.ok(element, `Missing fixture control ${name}`);
      return element.ref;
    },
    async close() {
      await module.close();
      await context.close();
    },
  };
}

for (const humanInput of [undefined, true]) {
  test(`batch clicks use ${humanInput ? "explicitly paced" : "direct"} pointer input`, async () => {
    const s = await setup(
      `<button onclick="this.textContent='Ready'">Start</button>
       <button style="margin-left:400px" onclick="this.textContent='Done'">Finish</button>
       <script>document.onmousemove = event => {
         if (event.clientX > 100 && event.clientX < 400) document.body.dataset.crossed = "yes"
       }</script>`,
      humanInput,
    );
    try {
      const result = await s.capability.execute("browser_batch", {
        tab: s.tab,
        actions: [
          { type: "click", target: s.ref("Start") },
          { type: "click", target: s.ref("Finish") },
        ],
      });
      assert.equal(result.status, "succeeded", result.message);
      // Both the actionability trial and click can move to the target. Only a paced path
      // sends mouse events in the gap between the buttons.
      const crossed = await s.page.locator("body").getAttribute("data-crossed");
      assert.equal(crossed, humanInput ? "yes" : null);
    } finally {
      await s.close();
    }
  });
}

test("batch typing waits for a picker to focus its same-label editor on the next frame", async () => {
  const s = await setup(
    `<input aria-label="Departure" onclick="requestAnimationFrame(() => { this.hidden = true; const editor = document.querySelector('#editor'); editor.hidden = false; editor.focus() })">
     <input id="editor" aria-label="Departure" hidden>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [{ type: "fill", target: s.ref("Departure"), text: "January 15, 2027" }],
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("#editor").inputValue(), "January 15, 2027");
  } finally {
    await s.close();
  }
});

test("default batch enters keys in the overlay and stops when focus leaves it", async () => {
  const s = await setup(
    `<input aria-label="City" onclick="document.querySelector('#overlay').focus()">
     <input id="overlay" oninput="if(this.value === 'Zu') document.querySelector('#other').focus()">
     <input id="other">`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [{ type: "fill", target: s.ref("City"), text: "Zurich" }],
    });
    assert.notEqual(result.status, "succeeded");
    assert.equal(await s.page.locator("#overlay").inputValue(), "Zu");
    assert.equal(await s.page.locator("#other").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("batch fills independent grounded fields and submits with one final observation", async () => {
  const s = await setup(
    `<form onsubmit="event.preventDefault();document.querySelector('output').textContent=new FormData(this).get('first')+':'+new FormData(this).get('second')"><label>First<input name="first"></label><label>Second<input name="second"></label><button>Save</button></form><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: s.ref("First"), text: "Ada" },
        { type: "fill", target: s.ref("Second"), text: "Lovelace" },
        { type: "click", target: s.ref("Save") },
      ],
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "Ada:Lovelace");
    assert.equal(result.batch!.completed, 3);
    assert.deepEqual(
      result.batch!.steps.map(({ index, status }) => ({ index, status })),
      [
        { index: 0, status: "succeeded" },
        { index: 1, status: "succeeded" },
        { index: 2, status: "succeeded" },
      ],
    );
    assert.equal(result.timing!.spans.filter((span) => span.stage === "observation").length, 1);
    assert.match(result.observation!.text, /Ada:Lovelace/);
  } finally {
    await s.close();
  }
});

test("batch can press a field after its own fill without accepting unrelated target changes", async () => {
  const s = await setup(
    `<label>Query<input onkeydown="if(event.key==='Enter')document.querySelector('output').textContent=this.value"></label><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: s.ref("Query"), text: "invoice" },
        { type: "press", target: s.ref("Query"), key: "Enter" },
      ],
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "invoice");
    assert.equal(result.batch!.completed, 2);
  } finally {
    await s.close();
  }
});

test("batch stops on same-URL replacement instead of filling a newly rendered element", async () => {
  const s = await setup(
    `<label>First<input oninput="document.querySelector('#second').outerHTML='<input id=second aria-label=Second>'"></label><input id="second" aria-label="Second"><button onclick="document.querySelector('output').textContent='submitted'">Save</button><output></output>`,
  );
  try {
    const before = s.page.url();
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: s.ref("First"), text: "changed" },
        { type: "fill", target: s.ref("Second"), text: "must not arrive" },
        { type: "click", target: s.ref("Save") },
      ],
    });
    assert.equal(result.status, "failed", result.message);
    assert.equal(s.page.url(), before);
    assert.equal(await s.page.getByLabel("Second").inputValue(), "");
    assert.equal(await s.page.locator("output").textContent(), "");
    assert.deepEqual(
      result.batch!.steps.map((step) => step.status),
      ["succeeded", "failed", "not_run"],
    );
    assert.equal(result.batch!.completed, 1);
    assert.equal(result.timing!.spans.filter((span) => span.stage === "observation").length, 1);
  } finally {
    await s.close();
  }
});

test("batch preserves completed effects and never replays them after a later failure", async () => {
  const s = await setup(
    `<button onclick="document.querySelector('output').textContent=Number(document.querySelector('output').textContent)+1">Increment</button><button disabled>Blocked</button><button onclick="document.querySelector('output').textContent='unexpected'">Finish</button><output>0</output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Increment") },
        { type: "click", target: s.ref("Blocked") },
        { type: "click", target: s.ref("Finish") },
      ],
    });
    assert.equal(result.status, "failed", result.message);
    assert.equal(await s.page.locator("output").textContent(), "1");
    assert.deepEqual(
      result.batch!.steps.map((step) => step.status),
      ["succeeded", "failed", "not_run"],
    );
    assert.equal(result.batch!.completed, 1);
  } finally {
    await s.close();
  }
});

test("batch stops after navigation and does not execute remaining old-page actions", async () => {
  const s = await setup(`<a href="${fixture.origin}/help">Continue</a><button>Old action</button>`);
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Continue") },
        { type: "click", target: s.ref("Old action") },
      ],
    });
    assert.equal(result.status, "failed", result.message);
    assert.equal(s.page.url(), fixture.origin + "/help");
    assert.deepEqual(
      result.batch!.steps.map((step) => step.status),
      ["succeeded", "not_run"],
    );
    assert.equal(result.batch!.completed, 1);
    assert.match(result.observation!.text, /Invoice help/);
  } finally {
    await s.close();
  }
});

for (const interruption of ["cancel", "takeover"] as const) {
  test(`batch stops subsequent input after ${interruption} during dispatch`, async () => {
    const s = await setup(
      `<label>First<input oninput="window.interruptBatch()"></label><label>Second<input></label>`,
    );
    const controller = new AbortController();
    let handoff: ReturnType<BrowserModule["takeover"]> | undefined;
    let interrupted = false;
    try {
      await s.page.exposeFunction("interruptBatch", () => {
        interrupted = true;
        if (interruption === "cancel") controller.abort();
        else handoff = s.module.takeover(s.task, s.tab, "Owner interrupted batch");
      });
      const result = await s.capability.execute(
        "browser_batch",
        {
          tab: s.tab,
          actions: [
            { type: "fill", target: s.ref("First"), text: "dispatched" },
            { type: "fill", target: s.ref("Second"), text: "must not arrive" },
          ],
        },
        controller.signal,
      );
      if (handoff) await handoff;
      // The interruption fires on an input event, so typing must have begun before it. Then the
      // field holds only the keys typed before it: a non-empty prefix of the text, not all of it.
      assert.equal(interrupted, true, "the interruption never fired during typing");
      const typed = await s.page.getByLabel("First").inputValue();
      assert.ok(
        typed.length > 0 && "dispatched".startsWith(typed) && typed.length < "dispatched".length,
        typed,
      );
      assert.equal(await s.page.getByLabel("Second").inputValue(), "");
      assert.notEqual(result.status, "succeeded");
      assert.equal(result.batch!.steps[1]!.status, "not_run");
      assert.ok(["succeeded", "uncertain"].includes(result.batch!.steps[0]!.status));
    } finally {
      await s.close();
    }
  });
}

test("batch rejects an invalid later action before dispatching any earlier valid action", async () => {
  const s = await setup(
    `<button onclick="document.querySelector('output').textContent='changed'">Change</button><output>unchanged</output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Change") },
        { type: "visual_click", screenshot: "invalid-screenshot", x: 1, y: 1 },
      ],
    });
    assert.equal(result.status, "failed");
    assert.equal(await s.page.locator("output").textContent(), "unchanged");
  } finally {
    await s.close();
  }
});

test("batch rejects another tab's grounded reference without touching either tab", async () => {
  const s = await setup(`<label>Message<input></label>`);
  try {
    const opened = await s.capability.execute("browser_open", {
      identity: "owner",
      url: fixture.origin + "/controls",
    });
    assert.equal(opened.status, "succeeded");
    const foreign = opened.observation!.elements.find((item) => item.name === "Message");
    assert.ok(foreign);
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [{ type: "fill", target: foreign.ref, text: "wrong tab" }],
    });
    assert.equal(result.status, "failed");
    assert.equal(result.batch!.completed, 0);
    assert.equal(result.batch!.steps[0]!.status, "failed");
    assert.equal(await s.page.getByLabel("Message").inputValue(), "");
    const other = s.page
      .context()
      .pages()
      .find((page) => page !== s.page);
    assert.ok(other);
    assert.equal(await other.getByLabel("Message").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("batch fill does not authorize a reused field whose meaning changes during input", async () => {
  const s = await setup(
    `<input aria-label="Query" oninput="this.setAttribute('aria-label','Payment recipient')" onkeydown="if(event.key==='Enter')document.querySelector('output').textContent='submitted'"><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: s.ref("Query"), text: "invoice" },
        { type: "press", target: s.ref("Query"), key: "Enter" },
      ],
    });
    assert.equal(result.status, "failed");
    assert.equal(await s.page.getByLabel("Payment recipient").inputValue(), "invoice");
    assert.equal(await s.page.locator("output").textContent(), "");
    assert.deepEqual(
      result.batch!.steps.map((step) => step.status),
      ["succeeded", "failed"],
    );
  } finally {
    await s.close();
  }
});

test("batch stops after opening a popup even when its next original-page target remains valid", async () => {
  const s = await setup(
    `<a href="${fixture.origin}/help" target="_blank">Open help</a><button onclick="document.querySelector('output').textContent='unexpected'">Continue</button><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Open help") },
        { type: "click", target: s.ref("Continue") },
      ],
    });
    assert.ok(["failed", "uncertain"].includes(result.status), result.message);
    assert.equal(await s.page.locator("output").textContent(), "");
    assert.equal(s.page.context().pages().length, 2);
    assert.notEqual(result.tab, s.tab);
    assert.match(result.message!, /followed the new tab/);
    assert.equal(result.observation!.url, fixture.origin + "/help");
    assert.ok(["succeeded", "uncertain"].includes(result.batch!.steps[0]!.status));
    assert.equal(result.batch!.steps[1]!.status, "not_run");
  } finally {
    await s.close();
  }
});

test("batch stops after a download instead of dispatching the next valid control", async () => {
  const s = await setup(
    `<a href="${fixture.origin}/batch-download">Download</a><button onclick="document.querySelector('output').textContent='unexpected'">Continue</button><output></output>`,
  );
  try {
    await s.page.route("**/batch-download", (route) =>
      route.fulfill({
        status: 200,
        headers: { "content-disposition": 'attachment; filename="batch.csv"' },
        contentType: "text/csv",
        body: "name,total\nfixture,42\n",
      }),
    );
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Download") },
        { type: "click", target: s.ref("Continue") },
      ],
    });
    assert.equal(await s.page.locator("output").textContent(), "", result.message);
    assert.ok(["failed", "uncertain"].includes(result.status), result.message);
    // A failed batch also keeps its failure evidence; the download is the artifact under test.
    const downloads = result.artifacts?.filter((item) => item.name === "batch.csv") ?? [];
    assert.equal(downloads.length, 1);
    assert.equal(result.batch!.steps[1]!.status, "not_run");
  } finally {
    await s.close();
  }
});

test("a click's result names the file it downloaded, once, with its name scrubbed", async () => {
  const s = await setup(`<a href="${fixture.origin}/token-download">Download</a>`);
  // A token-shaped name, as a signed export link may give its file.
  const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxdWlldCJ9.c2lnbmF0dXJlLXZhbHVl";
  try {
    await s.page.route("**/token-download", (route) =>
      route.fulfill({
        status: 200,
        headers: { "content-disposition": `attachment; filename="${token}.csv"` },
        contentType: "text/csv",
        body: "name,total\nfixture,42\n",
      }),
    );
    const session = await openCapabilitySession({
      capability: s.capability,
      start: { tab: s.tab },
    });
    const result = await session.act({ type: "click", ref: s.ref("Download") });
    assert.equal(result.downloads?.length, 1, JSON.stringify(result));
    const [download] = result.downloads!;
    assert.equal(download!.name, "[redacted].csv");
    assert.equal(download!.size, 22);
    assert.doesNotMatch(JSON.stringify(result), /eyJhbGci/u);
    const again = await session.act({ type: "scroll", direction: "down" });
    assert.equal(again.downloads, undefined);
  } finally {
    await s.close();
  }
});

test("type with submit presses the focused replacement after suggestions re-render a field", async () => {
  const s = await setup(
    `<input aria-label="Query" oninput="const next=this.cloneNode();next.value=this.value;this.replaceWith(next);next.focus()" onkeydown="if(event.key==='Enter')document.querySelector('output').textContent=this.value"><output></output>`,
    false,
  );
  try {
    const session = await openCapabilitySession({
      capability: s.capability,
      start: { tab: s.tab },
    });
    const result = await session.act({
      type: "type",
      ref: s.ref("Query"),
      text: "invoice",
      submit: true,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(await s.page.locator("output").textContent(), "invoice");
  } finally {
    await s.close();
  }
});

test("batch steps find named elements an earlier step reveals, and skip an optional one", async () => {
  const s = await setup(
    `<button aria-expanded="false" onclick="document.querySelector('[role=listbox]').hidden=false;this.setAttribute('aria-expanded','true')">Trip type</button>
     <ul role="listbox" hidden><li role="option" onclick="document.querySelector('output').textContent='one way';this.parentElement.hidden=true">One way</li></ul>
     <label>Where to?<input></label><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Trip type") },
        { type: "click", named: { role: "option", name: "One way" } },
        { type: "click", named: { role: "button", name: "Done", optional: true } },
        { type: "fill", named: { name: "Where to?" }, text: "London" },
      ],
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "one way");
    assert.equal(await s.page.getByLabel("Where to?").inputValue(), "London");
    assert.match(
      result.batch!.steps[2]!.message ?? "",
      /^Skipped: No element matches button "Done"/u,
    );
    assert.equal(result.batch!.completed, 4);
  } finally {
    await s.close();
  }
});

test("batch fails a named step that matches nothing, after the steps before it", async () => {
  const s = await setup(`<button onclick="this.textContent='Pressed'">Press</button>`);
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "click", target: s.ref("Press") },
        { type: "click", named: { role: "button", name: "Search" } },
      ],
    });
    assert.equal(result.status, "failed");
    assert.match(result.message!, /No element matches button "Search"/u);
    assert.equal(result.batch!.steps[0]!.status, "succeeded");
  } finally {
    await s.close();
  }
});

test("batch goes on when a step only rewrites the address's query, as a search form does", async () => {
  const s = await setup(
    `<label>From<input oninput="history.replaceState(null,'','?from='+this.value)"></label><label>To<input></label>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: s.ref("From"), text: "Zurich" },
        { type: "fill", target: s.ref("To"), text: "London" },
      ],
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.getByLabel("To").inputValue(), "London");
    assert.match(s.page.url(), /\?from=Zurich$/u);
  } finally {
    await s.close();
  }
});

test("a batch step sent without a check is held to the element found, not the name asked for", async () => {
  const s = await setup(
    `<button onclick="document.querySelector('output').textContent='bought'">Done. Buy now</button><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [{ type: "click", named: { role: "button", name: "Done", plain: true } }],
    });
    assert.equal(result.status, "failed");
    assert.match(result.message!, /button "Done\. Buy now" may keep something on the site/u);
    assert.equal(result.batch!.steps[0]!.status, "not_run");
    assert.equal(await s.page.locator("output").textContent(), "");
  } finally {
    await s.close();
  }
});

test("a named suggestion can be picked before a custom autocomplete closes", async () => {
  const s = await setup(
    `<label>City<input role="combobox" aria-autocomplete="list" oninput="const b=document.querySelector('button'); setTimeout(()=>b.hidden=false,100); setTimeout(()=>b.hidden=true,1200)"></label>
     <button hidden onclick="document.querySelector('output').textContent='picked'">London</button><output></output>`,
    false,
  );
  try {
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: s.ref("City"), text: "Lon" },
        { type: "click", named: { role: "button", name: "London" } },
      ],
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "picked");
  } finally {
    await s.close();
  }
});

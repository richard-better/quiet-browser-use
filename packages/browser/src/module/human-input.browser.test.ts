import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "patchright";
import { BrowserModule } from "./index";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";
import { signIn } from "../testing/sign-in";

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
  directory = await mkdtemp(join(tmpdir(), "quiet-human-input-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

/** A module on a fresh owner context, with the page loaded to `html`. */
async function setup(html: string, options: { humanInput?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 1500,
    humanInput: options.humanInput,
    onHandoff: async () => {},
  });
  const task = crypto.randomUUID();
  const capability = module.bind(task, ["owner"]);
  const opened = await capability.execute("browser_open", {
    url: fixture.origin,
    identity: "owner",
  });
  assert.equal(opened.status, "succeeded");
  const page: Page = context.pages()[0]!;
  await page.setContent(html);
  const observed = await capability.execute("browser_observe", { tab: opened.tab! });
  assert.equal(observed.status, "succeeded");
  return {
    capability,
    module,
    task,
    page,
    tab: opened.tab!,
    observation: observed.observation!,
    close: async () => {
      await module.close();
      await context.close();
    },
  };
}

function refNamed(observation: { elements: { name: string; ref: string }[] }, name: string) {
  const ref = observation.elements.find((item) => item.name === name)?.ref;
  assert.ok(ref, `No element named ${name}`);
  return ref;
}

test("a click on a small button is one trusted click, reached along a visible path", async () => {
  const s = await setup(
    `<button id="small" style="position:absolute;left:300px;top:200px;width:24px;height:18px" aria-label="Small">x</button>`,
  );
  try {
    // The page records what it saw in attributes, which are readable as soon as the action returns.
    await s.page.evaluate(() => {
      const body = document.body;
      body.dataset.clicks = "";
      body.dataset.moves = "0";
      document.getElementById("small")!.addEventListener("click", (event) => {
        body.dataset.clicks += `${event.isTrusted},`;
      });
      document.addEventListener("mousemove", (event) => {
        if (event.isTrusted) body.dataset.moves = String(Number(body.dataset.moves) + 1);
      });
    });
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refNamed(s.observation, "Small") },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(await s.page.locator("body").getAttribute("data-clicks"), "true,");
    // Playwright alone sends one move to the target; the human path sends several.
    const moves = Number(await s.page.locator("body").getAttribute("data-moves"));
    assert.ok(moves > 3, `${moves} pointer moves`);
  } finally {
    await s.close();
  }
});

test("a drag between refs travels the human path with the button held", async () => {
  const s = await setup(
    `<div role="button" aria-label="Card" style="position:absolute;left:40px;top:40px;width:80px;height:40px"
      onpointerdown="document.body.dataset.held='0'">Card</div>
     <div role="group" aria-label="Done" style="position:absolute;left:400px;top:300px;width:120px;height:120px"
      onpointerup="if(document.body.dataset.held)document.body.dataset.dropped='yes'">Done</div>
     <script>document.addEventListener("pointermove", (event) => {
       if (event.buttons === 1 && document.body.dataset.held)
         document.body.dataset.held = String(Number(document.body.dataset.held) + 1);
     });</script>`,
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "drag",
        target: refNamed(s.observation, "Card"),
        // A drop zone is no control, so only the page text carries its ref.
        to: /group "Done" \[ref=([^\]]+)\]/.exec(s.observation.text)![1]!,
      },
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("body").getAttribute("data-dropped"), "yes");
    const held = Number(await s.page.locator("body").getAttribute("data-held"));
    assert.ok(held > 3, `${held} pointer moves with the button held`);
  } finally {
    await s.close();
  }
});

test("a held click trembles in place and releases after its hold", async () => {
  const s = await setup(
    `<button aria-label="Hold" style="position:absolute;left:200px;top:200px;width:160px;height:60px"
      onpointerdown="this.dataset.down=performance.now();this.dataset.moves='0'"
      onpointermove="if(event.buttons===1)this.dataset.moves=String(Number(this.dataset.moves)+1)"
      onpointerup="document.body.dataset.held=String(performance.now()-Number(this.dataset.down))">Hold</button>`,
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refNamed(s.observation, "Hold"), holdMs: 2000 },
    });
    assert.equal(result.status, "succeeded", result.message);
    const held = Number(await s.page.locator("body").getAttribute("data-held"));
    assert.ok(held >= 2000 && held < 4000, `held ${held} ms`);
    const moves = Number(await s.page.getByRole("button").getAttribute("data-moves"));
    assert.ok(moves > 5, `${moves} pointer moves while held`);
  } finally {
    await s.close();
  }
});

test("a fill types into a plain text input key by key and the value matches", async () => {
  const s = await setup(`<label>Code <input name="code" aria-label="Code" value="old"></label>`);
  try {
    await s.page.evaluate(() => {
      document.body.dataset.keys = "";
      document.addEventListener("keydown", (event) => {
        document.body.dataset.keys += `${event.key},`;
      });
    });
    const text = "Quiet2026";
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: refNamed(s.observation, "Code"), text },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(await s.page.locator('input[name="code"]').inputValue(), text);
    // Select-all and Backspace come first, then one key per character.
    const keys = (await s.page.locator("body").getAttribute("data-keys")) ?? "";
    assert.ok(keys.endsWith([...text].map((key) => `${key},`).join("")), keys);
  } finally {
    await s.close();
  }
});

test("a date field is still filled in one step", async () => {
  const s = await setup(`<label>Born <input type="date" name="born" aria-label="Born"></label>`);
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: refNamed(s.observation, "Born"), text: "2001-02-03" },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(await s.page.locator('input[name="born"]').inputValue(), "2001-02-03");
  } finally {
    await s.close();
  }
});

test("cancelling a long typed fill stops typing early and is not reported as succeeded", async () => {
  const s = await setup(`<label>Notes <input name="notes" aria-label="Notes"></label>`);
  try {
    const text = "a".repeat(100);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    const result = await s.capability.execute(
      "browser_act",
      { tab: s.tab, action: { type: "fill", target: refNamed(s.observation, "Notes"), text } },
      controller.signal,
    );
    clearTimeout(timer);
    assert.notEqual(result.status, "succeeded");
    const typed = await s.page.locator('input[name="notes"]').inputValue();
    assert.ok(typed.length < text.length, `typed ${typed.length} characters`);
    // Typing has stopped: the value does not keep growing after the cancel.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await s.page.locator('input[name="notes"]').inputValue(), typed);
  } finally {
    await s.close();
  }
});

test("a page scroll moves the page", async () => {
  const s = await setup(`<div style="height:4000px">Long page</div>`);
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "scroll", direction: "down", pixels: 600 },
    });
    assert.equal(result.status, "succeeded");
    assert.ok((await s.page.evaluate(() => window.scrollY)) >= 500);
  } finally {
    await s.close();
  }
});

test("a button whose top half sits under a fixed header is clicked on every attempt", async () => {
  const s = await setup(
    `<style>body { margin: 0 }</style><div style="position:fixed;top:0;left:0;width:100%;height:108px;background:#eee;z-index:10">Header</div><button id="wide" style="position:absolute;left:300px;top:90px;width:200px;height:40px" aria-label="Wide">Wide</button><output>0</output>`,
  );
  try {
    await s.page.evaluate(() => {
      document.getElementById("wide")!.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        const output = document.querySelector("output")!;
        output.textContent = String(Number(output.textContent) + 1);
      });
    });
    // Some landing points fall under the header; each click must still reach the button.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const result = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "click", target: refNamed(s.observation, "Wide") },
      });
      assert.equal(result.status, "succeeded", `attempt ${attempt}: ${result.message}`);
    }
    assert.equal(await s.page.locator("output").textContent(), "5");
  } finally {
    await s.close();
  }
});

test("text goes into the overlay input a field's click moves focus to, as a combobox's does", async () => {
  const s = await setup(
    `<input aria-label="Where from?" onclick="this.hidden = true; const overlay = document.getElementById('overlay'); overlay.hidden = false; overlay.focus()"><input id="overlay" hidden aria-label="Search origin">`,
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: refNamed(s.observation, "Where from?"), text: "Zurich" },
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("#overlay").inputValue(), "Zurich");
  } finally {
    await s.close();
  }
});

test("a password field's text never follows focus to another field", async () => {
  const s = await setup(
    `<input type="password" aria-label="Password" onclick="document.getElementById('other').focus()"><input id="other" aria-label="Other">`,
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: refNamed(s.observation, "Password"), text: "hunter2" },
    });
    assert.notEqual(result.status, "succeeded");
    assert.equal(await s.page.locator("#other").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("typing stops when the page moves focus mid-text and the rest does not reach another field", async () => {
  const s = await setup(
    `<label>Code <input name="code" aria-label="Code" oninput="if (this.value.length === 1) document.getElementById('other').focus()"></label><label>Other <input id="other" name="other" aria-label="Other"></label>`,
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: refNamed(s.observation, "Code"), text: "ab-cd ef" },
    });
    assert.equal(result.status, "uncertain");
    assert.equal(await s.page.locator('input[name="code"]').inputValue(), "a");
    assert.equal(await s.page.locator('input[name="other"]').inputValue(), "");
  } finally {
    await s.close();
  }
});

test("sign-in stops typing the password when the page moves focus, and no character reaches another field", async () => {
  const s = await setup(
    `<form method="post" action="/login"><input name="username"><input name="password" type="password" oninput="if (this.value.length === 1) document.querySelector('[name=note]').focus()"><input name="note"><button type="submit">Sign in</button></form>`,
  );
  try {
    const result = await signIn(s.capability, {
      tab: s.tab,
      account: "work-account",
    });
    assert.notEqual(result.status, "succeeded");
    assert.equal(await s.page.locator('input[name="note"]').inputValue(), "");
    const password = await s.page.locator('input[name="password"]').inputValue();
    assert.ok("fixture-work-9x".startsWith(password) && password.length < 15, password);
  } finally {
    await s.close();
  }
});

test("with human input off, a batch interrupted during a fill stops before the next field", async () => {
  const s = await setup(
    `<label>First<input oninput="window.interruptBatch()"></label><label>Second<input></label>`,
    { humanInput: false },
  );
  let handoff: ReturnType<BrowserModule["takeover"]> | undefined;
  try {
    await s.page.exposeFunction("interruptBatch", () => {
      handoff = s.module.takeover(s.task, s.tab, "Owner interrupted batch");
    });
    const result = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: refNamed(s.observation, "First"), text: "dispatched" },
        { type: "fill", target: refNamed(s.observation, "Second"), text: "must not arrive" },
      ],
    });
    if (handoff) await handoff;
    // The atomic fill lands in one step, so the first field holds all of its text.
    assert.equal(await s.page.getByLabel("First").inputValue(), "dispatched");
    assert.equal(await s.page.getByLabel("Second").inputValue(), "");
    assert.notEqual(result.status, "succeeded");
    assert.equal(result.batch!.steps[1]!.status, "not_run");
  } finally {
    await s.close();
  }
});

test("human typing commits change handlers without submitting or blurring", async () => {
  const s = await setup(
    `<input aria-label="Storage" value="3" onchange="document.querySelector('output').textContent=this.value+' TB'"><output>3 TB</output>`,
  );
  try {
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: refNamed(s.observation, "Storage"), text: "50" },
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.getByLabel("Storage").inputValue(), "50");
    assert.equal(await s.page.locator("output").textContent(), "50 TB");
    assert.equal(
      await s.page.getByLabel("Storage").evaluate((node) => node === document.activeElement),
      true,
    );
  } finally {
    await s.close();
  }
});

import assert from "node:assert/strict";
import { ARIA_PAGE_CHARACTERS } from "./observation/aria-observation";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
  directory = await mkdtemp(join(tmpdir(), "quiet-focused-"));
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

/** The ref on the first snapshot line matching `line`, read the way the model reads it. */
function refAt(text: string, line: RegExp) {
  const ref = /\[ref=([^\]]+)\]/.exec(text.split("\n").find((item) => line.test(item)) ?? "")?.[1];
  assert.ok(ref, `No ref on a line matching ${line} in:\n${text}`);
  return ref;
}

test("loaded-page search reaches a long article section with coherent text and controls", async () => {
  const s = await setup(
    `<main>${"<p>Unrelated introduction.</p>".repeat(900)}<section><h2>Refund deadline</h2><p>Request within 28 days.</p><button onclick="this.textContent='Request received'">Request refund</button></section></main>`,
  );
  try {
    const found = await s.capability.execute("browser_observe", {
      tab: s.tab,
      search: "Refund deadline",
    });
    assert.equal(found.status, "succeeded");
    assert.match(found.observation!.text, /Refund deadline/);
    assert.match(found.observation!.text, /28 days/);
    assert.doesNotMatch(found.observation!.text, /Unrelated introduction/);
    // The line before the heading is the section that contains it.
    const lines = found.observation!.text.split("\n");
    const heading = lines.findIndex((line) => line.includes('heading "Refund deadline"'));
    const region = refAt(lines[heading - 1]!, /- generic/);
    const section = await s.capability.execute("browser_observe", {
      tab: s.tab,
      target: region,
    });
    assert.match(section.observation!.text, /Refund deadline/);
    assert.match(section.observation!.text, /28 days/);
    assert.doesNotMatch(section.observation!.text, /Unrelated introduction/);
    const control = section.observation!.elements.find((item) => item.name === "Request refund")!;
    assert.ok(control);
    assert.match(
      section.observation!.text,
      new RegExp(`button "Request refund" \\[ref=${control.ref}\\]`),
    );
    const acted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: control.ref },
    });
    assert.equal(acted.status, "succeeded");
    assert.equal(await s.page.getByRole("button", { name: "Request received" }).count(), 1);
  } finally {
    await s.close();
  }
});

test("a search shows each match with the card it belongs to", async () => {
  const card = (title: string, price: string, seller: string) =>
    `<article><a href="/listing/${price}"><h2>${title}</h2></a><ul><li>3.6</li><li>190K mi</li></ul><p>${price}</p><button>See payment</button><p>${seller}</p></article>`;
  const s = await setup(
    `<main>${card("2007 Audi Q7", "$1,500", "Private Seller Exchange")}${card("2011 Audi A4", "$1,750", "Dealer")}${card("2012 Audi A6", "$2,100", "Dealer").repeat(4)}</main>`,
  );
  try {
    const found = await s.capability.execute("browser_observe", {
      tab: s.tab,
      search: "2007 Audi Q7",
    });
    assert.equal(found.status, "succeeded");
    const text = found.observation!.text;
    assert.match(text, /\/listing\/\$1,500/);
    assert.match(text, /190K mi/);
    assert.match(text, /Private Seller Exchange/);
    assert.doesNotMatch(text, /2011 Audi A4/);
    const every = await s.capability.execute("browser_observe", { tab: s.tab, search: "Audi" });
    assert.equal(every.observation!.text.split("\n---\n").length, 6);
    assert.match(every.observation!.text, /\$1,750/);
  } finally {
    await s.close();
  }
});

test("observation preserves portal, shadow, table and image context", async () => {
  const s = await setup(
    `<div style="width:0;height:0"><button style="position:absolute;top:30px" onclick="this.textContent='Menu opened'">Portal</button></div><div id="shadow"></div><table><tr><th>Month</th><th>Total</th></tr><tr><td>September</td><td>42</td></tr></table><img alt="Revenue doubled"><button aria-labelledby="label" aria-label="Wrong label"><img alt="Icon"></button><span id="label">Correct label</span>`,
  );
  try {
    await s.page.locator("#shadow").evaluate((node) => {
      node.attachShadow({ mode: "open" }).innerHTML = "<button>Shadow</button>";
    });
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    assert.equal(state.status, "succeeded");
    assert.match(state.observation!.text, /September/);
    assert.match(state.observation!.text, /Revenue doubled/);
    assert.deepEqual(
      state.observation!.elements.map((item) => item.name),
      ["Portal", "Shadow", "Correct label"],
    );
    const portal = state.observation!.elements.find((item) => item.name === "Portal")!;
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: portal.ref },
    });
    assert.equal(clicked.status, "succeeded");
    assert.ok(clicked.observation?.text.includes("Menu opened"));
  } finally {
    await s.close();
  }
});

test("revealing an element scrolls it into view and does nothing else", async () => {
  const s = await setup(
    `<div style="height:3000px">Top</div><button onclick="this.textContent='Clicked'">Horseback riding</button>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const revealed = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "reveal",
        target: refAt(observed.observation!.text, /button "Horseback riding"/),
      },
    });
    assert.equal(revealed.status, "succeeded", revealed.message);
    assert.ok(await s.page.evaluate(() => window.scrollY > 2000));
    assert.equal(await s.page.locator("button").textContent(), "Horseback riding");
  } finally {
    await s.close();
  }
});

test("a page of twenty thousand elements is observed and acted on in seconds", async () => {
  // Public Storage's results page held about 19,000 elements, where Playwright's select-all locator
  // did not answer in 30 seconds and the observation held the tab (live comparison
  // 2026-11-22T12-43-35.908Z). What made that page slow did not reproduce offline; this keeps a
  // page of that size fast.
  const s = await setup(
    `<button onclick="this.textContent='Pressed'">Find storage</button><div id="map"></div>`,
    10_000,
  );
  try {
    await s.page.evaluate(() => {
      const map = document.getElementById("map")!;
      for (let index = 0; index < 4_000; index++) {
        const marker = document.createElement("div");
        marker.innerHTML = "<span><i></i><b></b><em></em></span>";
        map.append(marker);
      }
    });
    const started = Date.now();
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    assert.equal(observed.status, "succeeded", observed.message);
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refAt(observed.observation!.text, /button "Find storage"/) },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
  } finally {
    await s.close();
  }
});

test("a picture's and a button-role link's addresses are read inside shadow roots too", async () => {
  // The addresses are read by one walk of each frame, which must enter open shadow roots as
  // Playwright's locators did. The locators took 4 to 10 seconds per observation on Samsung's TV
  // listing (live comparison 2026-11-22T17-45-51.896Z), which did not reproduce offline.
  const s = await setup(`<div id="host"></div>`);
  try {
    await s.page.evaluate((origin) => {
      const root = document.getElementById("host")!.attachShadow({ mode: "open" });
      root.innerHTML = `<a href="/tv/55" role="button">Compare</a><img alt="TV 55" width="120" height="120" src="${origin}/tv.svg">`;
    }, fixture.origin);
    // The compact page leaves a named element's address out; a full read shows it.
    const observed = await s.capability.execute("browser_observe", { tab: s.tab, full: true });
    const text = observed.observation!.text;
    assert.match(text, /button "Compare"[^\n]*:\n\s*- \/url: "\/tv\/55"/u);
    assert.match(text, /img "TV 55"[^\n]*:\n\s*- \/src: "[^"]*\/tv\.svg"/u);
  } finally {
    await s.close();
  }
});

test("a picture's address is in the snapshot; an icon's is not", async () => {
  const picture = `${fixture.origin}/frog.svg`;
  const s = await setup(
    `<img alt="Green tree frog" width="300" height="200" src="${picture}"><img alt="Share" width="16" height="16" src="${fixture.origin}/share.svg">`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const text = observed.observation!.text;
    assert.match(
      text,
      new RegExp(
        `img "Green tree frog" \\[ref=[^\\]]+\\]:\\n\\s+- /src: "${picture.replace(/[.]/g, "\\.")}"`,
      ),
    );
    assert.doesNotMatch(text, /share\.svg/);
  } finally {
    await s.close();
  }
});

test("a field under its own icon is filled; a field under a page-wide veil is not", async () => {
  // Picsart's URL box on imgur, shrunk under its link icon (live comparison 2026-11-21T20-05-59.929Z).
  const s = await setup(
    '<style>.wrap{position:relative;width:40px;height:38px}.wrap input{width:38px;height:38px;padding:0;border:0}.wrap i{position:absolute;left:0;top:0;width:38px;height:38px;background:#ccc}.veil{position:fixed;inset:0;background:rgba(0,0,0,.4)}</style><div class="wrap"><i></i><input aria-label="Image link"></div><div style="margin-top:20px"><input aria-label="Name"></div>',
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const fill = async (name: RegExp, text: string) =>
      s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "fill", target: refAt(observed.observation!.text, name), text },
      });
    const filled = await fill(/textbox "Image link"/, "https://example.test/frog.jpg");
    assert.equal(filled.status, "succeeded", filled.message);
    assert.equal(
      await s.page.getByLabel("Image link").inputValue(),
      "https://example.test/frog.jpg",
    );
    await s.page.getByLabel("Image link").evaluate((node) =>
      node.addEventListener("keydown", (event) => {
        if ((event as KeyboardEvent).key === "Enter") document.title = "Submitted";
      }),
    );
    const pressed = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "press",
        target: refAt(observed.observation!.text, /textbox "Image link"/),
        key: "Enter",
      },
    });
    assert.equal(pressed.status, "succeeded", pressed.message);
    assert.equal(await s.page.title(), "Submitted");
    await s.page.evaluate(() => {
      const veil = document.createElement("div");
      veil.className = "veil";
      document.body.append(veil);
    });
    const veiled = await fill(/textbox "Name"/, "Ada");
    assert.equal(veiled.status, "failed");
    assert.match(veiled.message!, /covered by/);
    assert.equal(await s.page.getByLabel("Name").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("a point of the screenshot names the element a click there lands on, and leaves the screenshot good for it", async () => {
  // A check of the click needs to know what is there (benchmark runs 018 and 053 on the cart
  // fixture, where "click at (64, 682)" on an "Add to cart" button was refused unseen).
  const s = await setup(
    "<style>body{margin:0}button{position:absolute;left:20px;top:20px;width:160px;height:40px}iframe{position:absolute;left:300px;top:0;width:300px;height:200px;border:4px solid #000}</style><button onclick=\"this.textContent='Added'\"><span>Add to cart</span></button><a href='/next' style='position:absolute;left:20px;top:100px;display:block;width:200px;height:40px'>Next <span onclick='event.preventDefault()' style='display:inline-block;width:60px;height:30px'>Buy</span></a><iframe srcdoc=\"<style>body{margin:0}</style><button style='margin:40px;width:120px;height:40px'>Inside</button>\"></iframe>",
  );
  try {
    await s.page.frameLocator("iframe").locator("button").waitFor();
    const observed = await s.capability.execute("browser_observe", {
      tab: s.tab,
      screenshot: true,
    });
    const screenshot = observed.observation!.screenshot!.id;
    const at = (x: number, y: number, id = screenshot) =>
      s.capability.execute("browser_observe", { tab: s.tab, at: { screenshot: id, x, y } });

    const button = await at(60, 40);
    assert.equal(button.status, "succeeded", button.message);
    assert.deepEqual(button.observation!.elements, [
      {
        ref: refAt(observed.observation!.text, /button "Add to cart"/),
        role: "button",
        name: "Add to cart",
      },
    ]);
    // A control inside a link answers for itself; the point on it is not called the link.
    assert.equal((await at(30, 120)).observation!.elements[0]?.role, "link");
    const nested = await at(70, 115);
    assert.equal(nested.status, "succeeded", nested.message);
    assert.notEqual(nested.observation!.elements[0]?.role, "link");
    const inside = await at(304 + 80, 4 + 60);
    assert.equal(inside.observation!.elements[0]?.name, "Inside");
    assert.equal(
      inside.observation!.elements[0]?.ref,
      refAt(observed.observation!.text, /button "Inside"/),
    );

    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "visual_click", screenshot, x: 60, y: 40 },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("button").textContent(), "Added");
    // The click used the screenshot up, as every action does.
    assert.equal((await at(60, 40)).status, "failed");
  } finally {
    await s.close();
  }
});

test("an animation elsewhere leaves a screenshot good for a click; a change under the point does not", async () => {
  // A canvas board beside an ad that never stops moving, as on chess.com (benchmark run 020).
  const s = await setup(
    '<style>@keyframes pulse{0%{background:#f33}50%{background:#36f}100%{background:#f33}}.ad{position:absolute;left:400px;top:0;width:200px;height:200px;animation:pulse .5s linear infinite}</style><canvas width="250" height="100" onclick="document.querySelector(\'output\').textContent=\'Selected\'"></canvas><div class="ad"></div><output>Waiting</output>',
  );
  try {
    const paint = (color: string) =>
      s.page.locator("canvas").evaluate((node, color) => {
        const context = (node as HTMLCanvasElement).getContext("2d")!;
        context.fillStyle = color;
        context.fillRect(0, 0, 250, 100);
      }, color);
    await paint("green");
    const screenshot = async () =>
      (await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true })).observation!
        .screenshot!.id;
    const click = async (id: string) =>
      s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "visual_click", screenshot: id, x: 40, y: 40 },
      });

    const seen = await screenshot();
    await s.page.waitForTimeout(150);
    const clicked = await click(seen);
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "Selected");

    // A small control drawn near the point, as a confirmation button could be, is a change.
    const small = await screenshot();
    await s.page.locator("canvas").evaluate((node) => {
      const context = (node as HTMLCanvasElement).getContext("2d")!;
      context.fillStyle = "white";
      context.fillRect(50, 50, 6, 6);
    });
    const refused = await click(small);
    assert.equal(refused.status, "failed");
    assert.match(refused.message!, /changed under the point/);

    // So is a faint overlay across the point, which moves every pixel only a little.
    const faint = await screenshot();
    await s.page.evaluate(() => {
      const veil = document.createElement("div");
      veil.style.cssText =
        "position:absolute;left:0;top:0;width:250px;height:100px;background:rgba(255,255,255,.08)";
      document.body.append(veil);
    });
    const veiled = await click(faint);
    assert.equal(veiled.status, "failed");
    assert.match(veiled.message!, /changed under the point/);
    await s.page.evaluate(() => document.body.lastElementChild!.remove());

    const before = await screenshot();
    await paint("purple");
    const changed = await click(before);
    assert.equal(changed.status, "failed");
    assert.match(changed.message!, /changed under the point/);
  } finally {
    await s.close();
  }
});

test("screenshot actions are bound to exact task tab, pixels and current viewport", async () => {
  const s = await setup(
    '<style>::-webkit-scrollbar{width:12px}::-webkit-scrollbar-track{background:#eee}::-webkit-scrollbar-thumb{background:#888}</style><canvas width="250" height="100" onclick="document.querySelector(\'output\').textContent=\'Selected\'"></canvas><output>Waiting</output><p style="margin-top:2000px">Bottom</p>',
  );
  try {
    await s.page.locator("canvas").evaluate((node) => {
      if (!(node instanceof HTMLCanvasElement)) throw new Error("Expected canvas");
      const canvas = node;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "green";
      ctx.fillRect(0, 0, 250, 100);
      ctx.fillStyle = "white";
      ctx.fillText("Select", 20, 40);
    });
    const observed = await s.capability.execute("browser_observe", {
      tab: s.tab,
      screenshot: true,
    });
    const screenshot = observed.observation!.screenshot!;
    assert.ok(screenshot.data.startsWith("/9j/"));
    assert.deepEqual([screenshot.width, screenshot.height], [800, 600]);
    const other = await s.capability.execute("browser_open", {
      url: fixture.origin,
      identity: "owner",
      newTab: true,
    });
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: other.tab!,
          action: { type: "visual_click", screenshot: screenshot.id, x: 40, y: 40 },
        })
      ).status,
      "failed",
    );
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: { type: "visual_click", screenshot: screenshot.id, x: 900, y: 40 },
        })
      ).status,
      "failed",
    );
    await s.page.evaluate(() => window.scrollTo(0, 200));
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: { type: "visual_click", screenshot: screenshot.id, x: 40, y: 40 },
        })
      ).status,
      "failed",
    );
    await s.page.evaluate(() => window.scrollTo(0, 0));
    const fresh = await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true });
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "visual_click", screenshot: fresh.observation!.screenshot!.id, x: 40, y: 40 },
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "Selected");
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: {
            type: "visual_click",
            screenshot: fresh.observation!.screenshot!.id,
            x: 40,
            y: 40,
          },
        })
      ).status,
      "failed",
    );
  } finally {
    await s.close();
  }
});

test("visual drag produces an independent pointer drop receipt", async () => {
  const s = await setup(
    `<canvas width="300" height="100" onpointerdown="this.dataset.drag='yes'" onpointerup="if(this.dataset.drag==='yes'&&event.offsetX>180)document.querySelector('output').textContent='Moved'"></canvas><output>Waiting</output>`,
  );
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true });
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: {
        type: "visual_drag",
        screenshot: state.observation!.screenshot!.id,
        from: { x: 30, y: 30 },
        to: { x: 230, y: 30 },
      },
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "Moved");
  } finally {
    await s.close();
  }
});

test("nested scroll exposes virtualized items and rejects recycled node references", async () => {
  const s = await setup(
    `<div aria-label="Results" style="height:100px;overflow:auto" onscroll="this.querySelector('button').textContent='Item '+Math.floor(this.scrollTop/10)"><button>Item 0</button><div style="height:1500px"></div></div>`,
  );
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    const old = state.observation!.elements[0]!.ref;
    const region = refAt(state.observation!.text, /generic "Results"/);
    const scrolled = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "scroll", target: region, direction: "down", pixels: 300 },
    });
    assert.equal(scrolled.status, "succeeded");
    assert.equal(
      await s.page
        .locator("div")
        .first()
        .evaluate((node) => node.scrollTop),
      300,
    );
    assert.equal(await s.page.evaluate(() => scrollY), 0);
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: { type: "click", target: old },
        })
      ).status,
      "failed",
    );
    const fresh = await s.capability.execute("browser_observe", { tab: s.tab });
    const recycled = fresh.observation!.elements[0]!.ref;
    await s.page.locator("button").evaluate((node) => {
      node.textContent = "Different item";
    });
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: { type: "click", target: recycled },
        })
      ).status,
      "failed",
    );
  } finally {
    await s.close();
  }
});

/** Observes the page, drifts it, then clicks each line's element and returns the handlers reached. */
async function clicksReach(html: string, lines: RegExp[], drift?: (page: Page) => Promise<void>) {
  const s = await setup(html);
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    const refs = lines.map((line) => refAt(state.observation!.text, line));
    await drift?.(s.page);
    for (const [at, ref] of refs.entries()) {
      const result = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "click", target: ref },
      });
      assert.equal(result.status, "succeeded", `${lines[at]}: ${JSON.stringify(result)}`);
    }
    return (await s.page.evaluate(() => document.body.dataset.hits ?? ""))
      .split(",")
      .filter(Boolean);
  } finally {
    await s.close();
  }
}

const hit = (name: string) =>
  `onclick="document.body.dataset.hits=(document.body.dataset.hits||'')+',${name}'"`;

test("a clickable generic element is named by its text as in the observation", async () => {
  assert.deepEqual(
    await clicksReach(
      `<div style="cursor:pointer" ${hit("airline")}>Finnair</div><div style="cursor:pointer" ${hit("other")}>Norwegian</div>`,
      [/generic.*Finnair/],
    ),
    ["airline"],
  );
});

test("a link and a tab with a nested tooltip keep their observed identity", async () => {
  assert.deepEqual(
    await clicksReach(
      `<a href="#month" ${hit("month")}>Show whole month</a><div style="cursor:pointer" role="tab" tabindex="0" ${hit("best")}><div><span>Best</span></div><div>Learn more about ranking</div></div>`,
      [/link "Show whole month"/, /tab "Best/],
    ),
    ["month", "best"],
  );
});

test("a duration that drifts is a live value, not a different control", async () => {
  assert.deepEqual(
    await clicksReach(
      `<div style="cursor:pointer" role="radio" aria-checked="false" tabindex="0" id="r" aria-label="Cheapest 24 hours 58 minutes average" ${hit("cheapest")}>o</div>`,
      [/radio/],
      async (page) => {
        await page.locator("#r").evaluate((node) => {
          node.setAttribute("aria-label", "Cheapest 24 hours 40 minutes average");
        });
      },
    ),
    ["cheapest"],
  );
});

test("a drifted control does not make the other refs of the observation unresolvable", async () => {
  assert.deepEqual(
    await clicksReach(
      `<button ${hit("a")}>Continue</button><div style="cursor:pointer" role="radio" aria-checked="false" tabindex="0" id="r" aria-label="Cheapest 24 hours 58 minutes average" ${hit("b")}>o</div><button id="c" ${hit("c")}>Price 120 euros</button>`,
      [/button "Continue"/, /radio/, /button "Price/],
      async (page) => {
        await page.locator("#r").evaluate((node) => {
          node.setAttribute("aria-label", "Cheapest 24 hours 40 minutes average");
        });
        await page.locator("#c").evaluate((node) => {
          node.textContent = "Price 95 euros";
        });
      },
    ),
    ["a", "b", "c"],
  );
});

test("the first click on a page of thousands of refs does not pay for the other refs", async () => {
  const refs = 3000;
  const s = await setup(
    `<style>button{display:inline-block;width:2px;height:2px;margin:1px;padding:0;border:0;overflow:hidden;vertical-align:top}</style>${Array.from({ length: refs }, (_, at) => `<button ${hit(`b${at}`)}>Item ${at}</button>`).join("")}`,
  );
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    const text = state.observation!.text;
    const items = text.split("\n").filter((line) => /button "Item \d+"/.test(line));
    // Each line is about 35 characters, so the first part holds a part's worth of them.
    assert.ok(
      items.length >= ARIA_PAGE_CHARACTERS / 40,
      `${items.length} refs on the first page of the observation`,
    );
    const chosen = [items[0]!, items[Math.floor(items.length / 2)]!, items.at(-1)!];
    const started = Date.now();
    for (const line of chosen) {
      const result = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "click", target: refAt(line, /button/) },
      });
      assert.equal(result.status, "succeeded", JSON.stringify(result));
    }
    assert.ok(Date.now() - started < 6000, `three clicks took ${Date.now() - started} ms`);
    assert.deepEqual(
      (await s.page.evaluate(() => document.body.dataset.hits ?? "")).split(",").filter(Boolean),
      chosen.map((line) => `b${/Item (\d+)/.exec(line)![1]}`),
    );
  } finally {
    await s.close();
  }
});

test("dialogs are observed and explicitly resolved without repeating the triggering write", async () => {
  const s = await setup(
    `<button onclick="if(confirm('Submit once?')){document.querySelector('output').textContent='Received once';this.disabled=true}">Submit</button><output>Waiting</output>`,
  );
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: state.observation!.elements[0]!.ref },
    });
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    assert.equal(observed.status, "succeeded");
    assert.equal(observed.observation!.dialog!.message, "Submit once?");
    const accepted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "dialog", dialog: observed.observation!.dialog!.id, accept: true },
    });
    assert.equal(accepted.status, "succeeded");
    assert.equal(await s.page.locator("output").textContent(), "Received once");
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: { type: "dialog", dialog: observed.observation!.dialog!.id, accept: true },
        })
      ).status,
      "failed",
    );
  } finally {
    await s.close();
  }
});

test("page calls in browser code fail at once while a dialog blocks the page", async () => {
  const s = await setup(
    `<button onclick="confirm('Submit once?')">Submit</button><output>Waiting</output>`,
  );
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: state.observation!.elements[0]!.ref },
    });
    assert.ok((await s.capability.execute("browser_observe", { tab: s.tab })).observation!.dialog);
    for (const code of [
      `return await page.locator("output").textContent();`,
      `await page.getByRole("button", { name: "Submit" }).click();`,
      `return await page.title();`,
    ]) {
      const result = await s.capability.execute("browser_run", { tab: s.tab, code });
      assert.equal(result.status, "failed", code);
      assert.match(result.message!, /Resolve the observed dialog/, code);
    }
  } finally {
    await s.close();
  }
});

test("a click whose uncertain result shows the dialog it opened can resolve that dialog without observing again", async () => {
  const s = await setup(
    `<button onclick="if(confirm('Submit once?')){window.sent=(window.sent||0)+1;document.querySelector('output').textContent='Received '+window.sent}">Submit</button><output>Waiting</output>`,
  );
  try {
    const clicked = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByRole("button", { name: "Submit" }).click();`,
    });
    assert.equal(clicked.status, "uncertain", clicked.message);
    const dialog = clicked.observation!.dialog!;
    assert.equal(dialog.message, "Submit once?");
    // Only the dialog the click opened is admitted: other input still needs a fresh observation.
    const refused = [
      `await browser.act({ type: "dialog", dialog: "another-dialog", accept: true });`,
      `await browser.act({ type: "navigate", url: ${JSON.stringify(fixture.origin)} });`,
    ];
    for (const code of refused) {
      const result = await s.capability.execute("browser_run", { tab: s.tab, code });
      assert.equal(result.status, "failed", code);
      assert.match(result.message!, /uncertain action requires a fresh observation/, code);
    }
    const accepted = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `return await browser.act({ type: "dialog", dialog: ${JSON.stringify(dialog.id)}, accept: true });`,
    });
    assert.equal(accepted.status, "succeeded", accepted.message);
    assert.equal(await s.page.locator("output").textContent(), "Received 1");
    // The resolved dialog cannot be resolved again.
    const again = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await browser.act({ type: "dialog", dialog: ${JSON.stringify(dialog.id)}, accept: true });`,
    });
    assert.equal(again.status, "failed");
    assert.equal(await s.page.locator("output").textContent(), "Received 1");
  } finally {
    await s.close();
  }
});

const UNCERTAIN =
  "The operation was dispatched but completion could not be verified. Observe its effects before deciding whether to retry.";

test("a click that opens a dialog returns as soon as it opens, by every way of clicking", async () => {
  const html = `<button onclick="if(confirm('Submit once?')){window.sent=(window.sent||0)+1;document.querySelector('output').textContent='Received '+window.sent}">Submit</button><output>Waiting</output>`;
  const clicks = [
    {
      way: "browser_act",
      name: "browser_act",
      input: (ref: string) => ({ action: { type: "click", target: ref } }),
    },
    {
      way: "browser_batch",
      name: "browser_batch",
      input: (ref: string) => ({ actions: [{ type: "click", target: ref }] }),
    },
    {
      way: "browser.act in browser_run",
      name: "browser_run",
      input: (ref: string) => ({
        code: `return await browser.act({ type: "click", target: ${JSON.stringify(ref)} });`,
        includeObservation: true,
      }),
    },
    {
      way: "a locator in browser_run",
      name: "browser_run",
      input: () => ({ code: `await page.getByRole("button", { name: "Submit" }).click();` }),
    },
  ] as const;
  for (const { way, name, input } of clicks) {
    // The action timeout the service runs with: the dialog opens within milliseconds, and the
    // click used to wait all of this out before returning.
    const s = await setup(html, 5000);
    try {
      const ref = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!
        .elements[0]!.ref;
      const started = performance.now();
      const clicked = await s.capability.execute(name, { tab: s.tab, ...input(ref) });
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2500, `${way}: the click took ${Math.round(elapsed)} ms`);
      assert.equal(clicked.status, "uncertain", way);
      assert.equal(
        clicked.message,
        way === "browser_batch"
          ? `Batch stopped at step 1. ${UNCERTAIN} Later steps were not run.`
          : UNCERTAIN,
        way,
      );
      const dialog =
        way === "browser_act"
          ? (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.dialog!
          : clicked.observation!.dialog!;
      assert.equal(dialog.message, "Submit once?", way);
      assert.equal(dialog.type, "confirm", way);
      const accepted = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "dialog", dialog: dialog.id, accept: true },
      });
      assert.equal(accepted.status, "succeeded", `${way}: ${accepted.message}`);
      assert.match(accepted.observation!.text, /Received 1/, way);
      assert.equal(await s.page.locator("output").textContent(), "Received 1", way);
    } finally {
      await s.close();
    }
  }
});

test("input a dialog held finishes inside the action that resolves the dialog", async () => {
  // The dialog opens on the button press, so the release that completes the click is still to
  // come when the click returns.
  const s = await setup(
    `<button onmousedown="confirm('Press once?')" onclick="window.clicks=(window.clicks||0)+1;document.querySelector('output').textContent='Clicked '+window.clicks">Submit</button><output>Waiting</output>`,
    5000,
  );
  try {
    const ref = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!
      .elements[0]!.ref;
    const clicked = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `return await browser.act({ type: "click", target: ${JSON.stringify(ref)} });`,
      includeObservation: true,
    });
    assert.equal(clicked.status, "uncertain", clicked.message);
    const accepted = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `return await browser.act({ type: "dialog", dialog: ${JSON.stringify(clicked.observation!.dialog!.id)}, accept: true });`,
    });
    assert.equal(accepted.status, "succeeded", accepted.message);
    assert.match(accepted.observation!.text, /Clicked 1/);
    assert.equal(await s.page.locator("output").textContent(), "Clicked 1");
  } finally {
    await s.close();
  }
});

test("a click whose dialog outlasts the action timeout fails quietly and does not click again", async () => {
  const s = await setup(
    `<button onclick="if(confirm('Submit once?')){window.sent=(window.sent||0)+1;document.querySelector('output').textContent='Received '+window.sent}">Submit</button><output>Waiting</output>`,
    500,
  );
  try {
    const clicked = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByRole("button", { name: "Submit" }).click();`,
    });
    assert.equal(clicked.status, "uncertain", clicked.message);
    // The held click times out while the dialog stays open; its failure is nobody's to report.
    await sleep(1000);
    const accepted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "dialog", dialog: clicked.observation!.dialog!.id, accept: true },
    });
    assert.equal(accepted.status, "succeeded", accepted.message);
    assert.equal(await s.page.locator("output").textContent(), "Received 1");
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    assert.equal(observed.observation!.dialog, undefined);
  } finally {
    await s.close();
  }
});

test("baseline changes are explicit and unknown baselines request full resynchronization", async () => {
  const s = await setup("<p>Original fact</p><button>Action</button>");
  try {
    const initial = await s.capability.execute("browser_observe", { tab: s.tab });
    await s.page.locator("p").evaluate((node) => {
      node.textContent = "Updated fact";
    });
    const changed = await s.capability.execute("browser_observe", {
      tab: s.tab,
      baseline: initial.observation!.id,
    });
    // The changed line keeps the paragraph's ref, which still names it.
    const original = initial
      .observation!.text.split("\n")
      .find((line) => /Original fact/.test(line))!;
    assert.deepEqual(changed.observation!.changes, {
      baseline: initial.observation!.id,
      added: [original.replace("Original fact", "Updated fact")],
      removed: [original],
    });
    const unknown = await s.capability.execute("browser_observe", {
      tab: s.tab,
      baseline: "unknown",
      full: true,
    });
    assert.equal(unknown.observation!.resyncRequired, true);
    assert.match(unknown.observation!.text, /Updated fact/);

    // A pure reorder of otherwise-identical content still reports both lines as added and
    // removed: the diff is positional, not set-based.
    await s.page.setContent("<p>First</p><p>Second</p>");
    const baseline = await s.capability.execute("browser_observe", { tab: s.tab });
    await s.page.setContent("<p>Second</p><p>First</p>");
    const reordered = await s.capability.execute("browser_observe", {
      tab: s.tab,
      baseline: baseline.observation!.id,
    });
    const paragraphs = (lines: string[]) =>
      lines.filter((line) => line.includes("- paragraph")).map((line) => line.split(": ").at(-1));
    assert.equal(reordered.observation!.changes!.baseline, baseline.observation!.id);
    assert.deepEqual(paragraphs(reordered.observation!.changes!.added), ["Second", "First"]);
    assert.deepEqual(paragraphs(reordered.observation!.changes!.removed), ["First", "Second"]);
  } finally {
    await s.close();
  }
});

test("nested frames preserve identity and fresh control binding", async () => {
  const s = await setup(`<iframe src="${fixture.origin}/nested"></iframe>`);
  try {
    await s.page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByLabel("Message", { exact: true })
      .waitFor();
    const state = await s.capability.execute("browser_observe", { tab: s.tab });
    const control = state.observation!.elements.find((item) => item.name === "Message")!;
    // A ref inside a frame names its frame, and the snapshot nests it under all three iframes.
    assert.match(control.ref, /:f\d+e\d+$/);
    const line = state
      .observation!.text.split("\n")
      .find((item) => item.includes(`[ref=${control.ref}]`))!;
    assert.equal(
      state
        .observation!.text.split("\n")
        .filter((item) => /- iframe/.test(item) && item.search(/\S/) < line.search(/\S/)).length,
      3,
    );
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: { type: "fill", target: control.ref, text: "Nested update" },
        })
      ).status,
      "succeeded",
    );
    assert.equal(
      await s.page
        .frameLocator("iframe")
        .frameLocator("iframe")
        .frameLocator("iframe")
        .getByLabel("Message", { exact: true })
        .inputValue(),
      "Nested update",
    );
  } finally {
    await s.close();
  }
});

test("owner takeover invalidates screenshots and stale resume generations", async () => {
  const s = await setup("<button>Action</button>");
  try {
    const state = await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true });
    const handoff = await s.module.takeover(s.task, s.tab, "Review");
    assert.equal(s.module.handoffs(s.task)[0]!.id, handoff.id);
    assert.equal((await s.capability.execute("browser_observe", { tab: s.tab })).status, "failed");
    assert.equal(
      (
        await s.capability.execute("browser_act", {
          tab: s.tab,
          action: {
            type: "visual_click",
            screenshot: state.observation!.screenshot!.id,
            x: 30,
            y: 20,
          },
        })
      ).status,
      "failed",
    );
    await assert.rejects(s.module.resume(s.task, s.tab, handoff.generation + 1), /stale/);
    const resumed = await s.module.resume(s.task, s.tab, handoff.generation);
    assert.ok(resumed.elements.length);
    const next = await s.module.takeover(s.task, s.tab, "Review again");
    assert.ok(next.generation > handoff.generation);
    await assert.rejects(s.module.resume(s.task, s.tab, handoff.generation), /stale/);
    await s.module.resume(s.task, s.tab, next.generation);
  } finally {
    await s.close();
  }
});

test("deliverable release hands off outside the tab queue", { timeout: 5000 }, async () => {
  const s = await setup("<p>Completed receipt</p>");
  try {
    const result = await s.capability.execute("browser_release", {
      tab: s.tab,
      disposition: "deliverable",
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(result.handoff!.tab, s.tab);
    assert.equal((await s.capability.execute("browser_observe", { tab: s.tab })).status, "failed");
  } finally {
    await s.close();
  }
});

test("unproductive recovery stops input after the initial action and two retries, but not navigation", async () => {
  const s = await setup("<h1>Access denied</h1><button>Retry</button>");
  try {
    // Focused already, so a click changes nothing the page shows, not even the focus.
    await s.page.locator("button").focus();
    for (let attempt = 0; attempt < 3; attempt++) {
      const observed = await s.capability.execute("browser_observe", { tab: s.tab });
      const acted = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "click", target: observed.observation!.elements[0]!.ref },
      });
      assert.equal(acted.status, "succeeded");
    }
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const stopped = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: observed.observation!.elements[0]!.ref },
    });
    // The task is told and decides; the tab is not handed to the owner.
    assert.equal(stopped.status, "failed");
    assert.match(stopped.message!, /two recovery attempts/);
    assert.equal(stopped.handoff, undefined);
    const moved = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "navigate", url: fixture.origin },
    });
    assert.equal(moved.status, "succeeded", moved.message);
  } finally {
    await s.close();
  }
});

test("trying other controls after unproductive attempts is not refused, repeating one is", async () => {
  // A filter sheet that slides in without changing its text, as many sites' sheets do: the
  // first controls tried do nothing visible, and the agent goes on trying other ones.
  const s = await setup(
    `<button>Filters</button><button>Sort</button><button>Duration</button><p>179 files</p><output></output><button onclick="document.querySelector('output').textContent = 'Long videos'">Long</button>`,
  );
  try {
    await s.page.locator("button").first().focus();
    const click = async (name: string) => {
      const observed = await s.capability.execute("browser_observe", { tab: s.tab });
      const target = observed.observation!.elements.find((element) => element.name === name)!;
      return await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "click", target: target.ref },
      });
    };
    const code = (source: string) =>
      s.capability.execute("browser_run", { tab: s.tab, code: source });
    // A locator that matches nothing, a wait for text already shown, and three controls that do
    // nothing visible: none of them is a retry of another.
    assert.equal(
      (await code("await page.getByRole('button',{name:'Missing',exact:true}).click();")).status,
      "failed",
    );
    assert.equal(
      (await code("await browser.act({type:'wait',text:'179 files'});")).status,
      "succeeded",
    );
    for (const name of ["Filters", "Sort", "Duration"])
      assert.equal((await click(name)).status, "succeeded");
    const effective = await click("Long");
    assert.equal(effective.status, "succeeded", effective.message);
    assert.equal(await s.page.locator("output").textContent(), "Long videos");
    // The same control three times without an effect is a loop, and the fourth is refused. The
    // first click moves focus to it, which the page shows.
    assert.equal((await click("Sort")).status, "succeeded");
    for (let attempt = 0; attempt < 3; attempt++)
      assert.equal((await click("Sort")).status, "succeeded");
    const stopped = await click("Sort");
    assert.equal(stopped.status, "failed");
    assert.match(stopped.message!, /two recovery attempts/);
    assert.equal((await click("Filters")).status, "succeeded");
  } finally {
    await s.close();
  }
});

test("an observed tab stays actionable while its accessible label reports changing prices", async () => {
  const s = await setup(
    '<div role="tab" aria-label="Cheapest from Fetching results 2996 euros">Cheapest</div><output></output>',
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const target = observed.observation!.elements.find((item) => item.role === "tab")!;
    await s.page.locator('[role="tab"]').evaluate((node) => {
      node.setAttribute("aria-label", "Cheapest from Fetching results 1684 euros");
      node.addEventListener("click", () => {
        document.querySelector("output")!.textContent = "Cheapest selected";
      });
    });
    const acted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: target.ref },
    });
    assert.equal(acted.status, "succeeded", acted.message);
    assert.equal(await s.page.locator("output").textContent(), "Cheapest selected");
  } finally {
    await s.close();
  }
});

test("observed accessible names ignore hidden tooltip content and sparse row decorations", async () => {
  const s = await setup(
    `<div role="tab" onclick="document.querySelector('#tab-result').textContent='tab clicked'">Cheapest from 1350 euros Learn more about ranking<span hidden>Close dialog Looking for the lowest fares?</span></div><button onclick="document.querySelector('#row-result').textContent='row clicked'"><span>· </span><span>··</span><span hidden>More flight details and booking options</span></button><output id="tab-result"></output><output id="row-result"></output>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const tab = observed.observation!.elements.find((element) => element.role === "tab")!;
    const row = observed.observation!.elements.find((element) => element.name === "· ··");
    assert.ok(row, observed.observation!.text);
    assert.match(
      observed.observation!.text,
      /tab "Cheapest from 1350 euros Learn more about ranking"/,
    );
    assert.doesNotMatch(observed.observation!.text, /Close dialog Looking for the lowest fares/);

    const clickedTab = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: tab.ref },
    });
    assert.equal(clickedTab.status, "succeeded", clickedTab.message);
    const clickedRow = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: row.ref },
    });
    assert.equal(clickedRow.status, "succeeded", clickedRow.message);
    assert.equal(await s.page.locator("#tab-result").textContent(), "tab clicked");
    assert.equal(await s.page.locator("#row-result").textContent(), "row clicked");
  } finally {
    await s.close();
  }
});

test("a canvas grid covering an observed date cell still activates the cell", async () => {
  const s = await setup(
    `<button style="position:absolute;left:100px;top:100px;width:220px;height:80px" onclick="document.querySelector('output').textContent='Jun 13 selected'">€1,350, cheapest price, Jun 13 to Jun 30</button><canvas role="grid" width="220" height="80" style="position:absolute;left:100px;top:100px;width:220px;height:80px"></canvas><output></output>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const cell = observed.observation!.elements.find((element) =>
      element.name.includes("cheapest price"),
    )!;
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: cell.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "Jun 13 selected");
  } finally {
    await s.close();
  }
});

test("a checkbox under its own label, and a label under its own checkbox, still toggle", async () => {
  // Shop filters lay a styled label over the checkbox it names, or a transparent checkbox over a
  // colour swatch's label; either way the control is what the click sets.
  const s = await setup(
    `<div style="position:relative;height:40px"><input type="checkbox" id="large" style="position:absolute;left:0;top:0;width:16px;height:16px;margin:0"><label for="large" style="position:absolute;left:0;top:0;width:200px;height:24px;background:white">L (361 products)</label></div>
    <div style="position:relative;height:40px"><label for="black" style="display:block;width:120px;height:30px">Black</label><input type="checkbox" id="black" aria-label="Black swatch" style="position:absolute;left:0;top:0;width:120px;height:30px;margin:0;opacity:0"></div>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const large = observed.observation!.elements.find((element) => element.role === "checkbox")!;
    const checked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: large.ref },
    });
    assert.equal(checked.status, "succeeded", checked.message);
    assert.equal(await s.page.locator("#large").isChecked(), true);
    const swatch = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "await page.getByText('Black',{exact:true}).click();",
    });
    assert.equal(swatch.status, "succeeded", swatch.message);
    assert.equal(await s.page.locator("#black").isChecked(), true);
  } finally {
    await s.close();
  }
});

test("same-document URL rewrites preserve observed element refs", async () => {
  const s = await setup("<button onclick=\"this.textContent = 'Selected'\">Select</button>");
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const target = observed.observation!.elements.find((item) => item.name === "Select")!;
    await s.page.evaluate(() => history.replaceState(null, "", "?tfs=CBwQ"));
    const acted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: target.ref },
    });
    assert.equal(acted.status, "succeeded", acted.message);
    assert.equal(await s.page.locator("button").textContent(), "Selected");
  } finally {
    await s.close();
  }
});

// Twenty-two observed scrolls, each waiting out the settle window: about 4.7 seconds.
test(
  "scrolls that move the page or a region are progress and scrolls past the end are not",
  { timeout: 15_000 },
  async () => {
    const s = await setup(
      '<p>Static text</p><div aria-label="Results" style="height:100px;overflow:auto"><p>Rows</p><div style="height:3000px"></div></div><div style="height:6000px"></div>',
    );
    const scroll = (direction: "up" | "down", target?: string) =>
      s.capability.execute("browser_act", {
        tab: s.tab,
        action:
          target === undefined
            ? { type: "scroll", direction, pixels: 300 }
            : { type: "scroll", direction, pixels: 300, target },
      });
    try {
      for (let step = 0; step < 5; step++) assert.equal((await scroll("down")).status, "succeeded");
      for (let step = 0; step < 4; step++) {
        // The scroll's own observation already delivered this page, so ask for the full text.
        const observed = await s.capability.execute("browser_observe", { tab: s.tab, full: true });
        assert.equal(
          (await scroll("down", refAt(observed.observation!.text, /generic "Results"/))).status,
          "succeeded",
        );
      }
      for (let step = 0; step < 5; step++) assert.equal((await scroll("up")).status, "succeeded");
      for (let step = 0; step < 3; step++) assert.equal((await scroll("up")).status, "succeeded");
      const stopped = await scroll("up");
      assert.equal(stopped.status, "failed");
      assert.match(stopped.message!, /two recovery attempts/);
    } finally {
      await s.close();
    }
  },
);

test("a canvas offers no semantic reference for an ungrounded click", async () => {
  const s = await setup(
    '<canvas width="300" height="100" onclick="document.querySelector(\'output\').textContent=\'WRONG\'"></canvas><output>Waiting</output>',
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    // Only the output carries a ref: the canvas is reachable by visual_click alone.
    const referenced = observed
      .observation!.text.split("\n")
      .filter((line) => line.includes("[ref="));
    assert.equal(referenced.length, 1);
    assert.match(referenced[0]!, /^- status \[ref=[^\]]+\]: Waiting$/);
    assert.deepEqual(observed.observation!.elements, []);
  } finally {
    await s.close();
  }
});

test("malformed actions receive actionable schema feedback and consume the recovery budget", async () => {
  const s = await setup('<canvas width="300" height="100"></canvas>');
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "tap", x: 20, y: 20 },
      });
      assert.equal(result.status, "failed");
      assert.match(result.message!, /visual_click/);
    }
    const stopped = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "tap", x: 20, y: 20 },
    });
    assert.equal(stopped.status, "failed");
    assert.match(stopped.message!, /two recovery attempts/);
  } finally {
    await s.close();
  }
});

test("resume completes its fresh observation before queued agent observations", async () => {
  const s = await setup(
    Array.from({ length: 50 }, (_, i) => `<button>Choice ${i}</button>`).join(""),
  );
  try {
    const h = await s.module.takeover(s.task, s.tab, "Review");
    const order: string[] = [];
    const resumed = s.module.resume(s.task, s.tab, h.generation).then((value) => {
      order.push("resume");
      return value;
    });
    const observed = s.capability.execute("browser_observe", { tab: s.tab }).then((value) => {
      order.push("observe");
      return value;
    });
    await Promise.all([resumed, observed]);
    assert.deepEqual(order, ["resume", "observe"]);
    assert.equal((await observed).status, "succeeded");
  } finally {
    await s.close();
  }
});

for (const credential of ["password", "card"] as const)
  test(`model screenshots mask reflected ${credential} credentials`, async () => {
    const s = await setup(
      '<form method="post" action="/login"><input name="username"><input name="password" type="password"><button type="submit">Sign in</button></form>',
    );
    try {
      let reflected = "fixture-work-9x";
      if (credential === "password") {
        const authenticated = await signIn(s.capability, { tab: s.tab, account: "work-account" });
        assert.equal(authenticated.status, "succeeded");
      } else {
        await s.page.setContent(
          '<input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">',
        );
        await s.module.fillPaymentCredential(s.task, s.tab, fixture.origin, {
          type: "card",
          number: "4242424242424242",
          cvc: "123",
          exp_month: 12,
          exp_year: 2029,
        });
        reflected = "4242\u202f4242\u202f4242\u202f4242";
      }
      await s.page.setContent(`<p id="reflected">${reflected}</p><input value="${reflected}">`);
      const box = await s.page.locator("#reflected").boundingBox();
      assert.ok(box);
      const observed = await s.capability.execute("browser_observe", {
        tab: s.tab,
        screenshot: true,
      });
      assert.equal(observed.observation!.text.includes(reflected), false);
      const data = observed.observation!.screenshot!.data;
      const pixel = await s.page.evaluate(
        async ({ data, x, y }) => {
          const image = new Image();
          image.src = "data:image/jpeg;base64," + data;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext("2d")!;
          context.drawImage(image, 0, 0);
          return Array.from(context.getImageData(x, y, 1, 1).data);
        },
        { data, x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) },
      );
      // The mask's magenta, within what JPEG compression moves a flat colour.
      for (const [channel, expected] of [255, 0, 255, 255].entries())
        assert.ok(Math.abs(pixel[channel]! - expected) <= 8, `pixel ${pixel.join(",")}`);
    } finally {
      await s.close();
    }
  });

test("an uncommitted child frame cannot hide readable page content", async () => {
  const s = await setup(
    "<main><h1>Readable dictionary</h1><p>Sustainability means continuing over time.</p></main>",
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested!: () => void;
  const requestSeen = new Promise<void>((resolve) => {
    requested = resolve;
  });
  await s.page.route("https://pending.fixture.test/frame", async (route) => {
    requested();
    await gate;
    await route.fulfill({ contentType: "text/html", body: "<p>Frame became readable.</p>" });
  });
  try {
    await s.page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.src = "https://pending.fixture.test/frame";
      document.body.append(frame);
    });
    await requestSeen;
    assert.ok(s.page.frames().some((frame) => frame.url() === ""));
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const observed = await Promise.race([
      s.capability.execute("browser_observe", { tab: s.tab }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error("Observation waited for an uncommitted child frame")),
          2000,
        );
      }),
    ]).finally(() => clearTimeout(deadline));
    assert.equal(observed.status, "succeeded");
    assert.match(observed.observation!.text, /Sustainability means continuing over time/);
    release();
    await s.page.frameLocator("iframe").getByText("Frame became readable.").waitFor();
    const loaded = await s.capability.execute("browser_observe", { tab: s.tab });
    assert.match(loaded.observation!.text, /Frame became readable/);
  } finally {
    release();
    await s.close();
  }
});

test("a navigating ad frame keeps the page's refs, and a ref in the frame it replaced fails", async () => {
  const s = await setup(
    `<button onclick="this.textContent='Bought'">Buy</button><iframe title="Ad" srcdoc="<button>Ad one</button>"></iframe>`,
  );
  // Ad frames navigate on their own, between the model reading the page and acting on it.
  const rotate = async (next: string) => {
    await s.page.evaluate((body) => {
      document.querySelector("iframe")!.srcdoc = body;
    }, `<button onclick="this.textContent='Clicked'">${next}</button>`);
    await s.page.frameLocator("iframe").getByText(next).waitFor();
  };
  const observe = async () =>
    (await s.capability.execute("browser_observe", { tab: s.tab, full: true })).observation!.text;
  try {
    await s.page.frameLocator("iframe").getByText("Ad one").waitFor();
    const ad = refAt(await observe(), /button "Ad one"/);
    await rotate("Ad two");
    // The ad's old button is gone; its ref must not land on the one that replaced it.
    const stale = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: ad },
    });
    assert.equal(stale.status, "failed");
    assert.equal(await s.page.frameLocator("iframe").getByText("Clicked").count(), 0);

    const buy = refAt(await observe(), /button "Buy"/);
    await rotate("Ad three");
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: buy },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.getByRole("button", { name: "Bought" }).count(), 1);
  } finally {
    await s.close();
  }
});

test("refs from one observation stay usable across actions in the same document", async () => {
  const s = await setup(
    `<label>From <input name="from"></label><label>To <input name="to"></label><button onclick="this.textContent='Priced'">Price</button>`,
  );
  try {
    const text = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text;
    // The model often acts on several refs of one snapshot in a row, as a batch does.
    for (const [line, action] of [
      [/textbox "From"/, { type: "fill", text: "77449" }],
      [/textbox "To"/, { type: "fill", text: "77084" }],
      [/button "Price"/, { type: "click" }],
    ] as const) {
      const acted = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { ...action, target: refAt(text, line) },
      });
      assert.equal(acted.status, "succeeded", acted.message);
    }
    assert.equal(await s.page.locator("input[name=from]").inputValue(), "77449");
    assert.equal(await s.page.locator("input[name=to]").inputValue(), "77084");
    assert.equal(await s.page.getByRole("button", { name: "Priced" }).count(), 1);
  } finally {
    await s.close();
  }
});

test("a new document drops refs, even where the same ref names an identical element", async () => {
  const s = await setup("");
  const url = `${fixture.origin}/identical`;
  await s.page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<button onclick="this.textContent='Clicked'">Go</button>`,
    }),
  );
  try {
    await s.page.goto(url);
    const go = refAt(
      (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text,
      /button "Go"/,
    );
    // The site reloads itself: a new document numbers the same button with the same ref.
    await s.page.reload();
    const acted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: go },
    });
    assert.equal(acted.status, "failed");
    assert.equal(await s.page.getByRole("button", { name: "Clicked" }).count(), 0);
  } finally {
    await s.close();
  }
});

test("a page too busy to answer at once keeps its document and refs", async () => {
  const s = await setup(`<button onclick="this.textContent='Clicked'">Go</button>`, 5_000);
  try {
    // The page's own script holds its main thread past a second, as a site's hydration can.
    await s.page.evaluate(() => {
      setTimeout(() => {
        const end = performance.now() + 1_500;
        while (performance.now() < end);
      });
    });
    const go = refAt(
      (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text,
      /button "Go"/,
    );
    const acted = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: go },
    });
    assert.equal(acted.status, "succeeded", acted.message);
    assert.equal(await s.page.getByRole("button", { name: "Clicked" }).count(), 1);
  } finally {
    await s.close();
  }
});

test("Enter that starts a slow page load succeeds instead of failing the action", async () => {
  const s = await setup("");
  const url = `${fixture.origin}/site-search`;
  await s.page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<form action="${fixture.origin}/slow-results"><label>Search <input name="q"></label></form>`,
    }),
  );
  // Slower than the action timeout, as a site's search results often are.
  await s.page.route(`${fixture.origin}/slow-results**`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await route.fulfill({ contentType: "text/html", body: "<h1>Results</h1>" });
  });
  try {
    await s.page.goto(url);
    const text = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text;
    const box = refAt(text, /textbox "Search"/);
    const searched = await s.capability.execute("browser_batch", {
      tab: s.tab,
      actions: [
        { type: "fill", target: box, text: "simple rate" },
        { type: "press", target: box, key: "Enter" },
      ],
    });
    assert.equal(searched.status, "succeeded", searched.message);
    // The results arrive after the action returns; the page's own timeout is shorter than that.
    await s.page.getByRole("heading", { name: "Results" }).waitFor({ timeout: 10_000 });
  } finally {
    await s.close();
  }
});

test("a page whose document loads slower than the action timeout still opens", async () => {
  const s = await setup("");
  const url = `${fixture.origin}/heavy-page`;
  // A render-blocking script holds DOMContentLoaded back, as heavy ad-laden pages do.
  await s.page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<h1>Compare breeds</h1><script src="${fixture.origin}/slow-script.js"></script><p>Loaded</p>`,
    }),
  );
  await s.page.route(`${fixture.origin}/slow-script.js`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await route.fulfill({ contentType: "text/javascript", body: "" });
  });
  try {
    const opened = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "navigate", url },
    });
    assert.equal(opened.status, "succeeded", opened.message);
    assert.match(opened.observation!.text, /Compare breeds/);
  } finally {
    await s.close();
  }
});

test("a date field filled in the wrong format fails plainly, naming the format, and input goes on", async () => {
  const s = await setup(
    `<label>Birth date <input type="date" name="born"></label><label>Name <input name="name"></label>`,
  );
  try {
    const text = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text;
    const born = refAt(text, /textbox "Birth date"|"Birth date"/);
    const wrong = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: born, text: "1987.06.15." },
    });
    // Nothing reached the page, so this is a failure to fix, not an effect to go and check.
    assert.equal(wrong.status, "failed");
    assert.match(wrong.message ?? "", /YYYY-MM-DD/);
    const right = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: born, text: "1987-06-15" },
    });
    assert.equal(right.status, "succeeded", right.message);
    assert.equal(await s.page.locator("input[name=born]").inputValue(), "1987-06-15");
  } finally {
    await s.close();
  }
});

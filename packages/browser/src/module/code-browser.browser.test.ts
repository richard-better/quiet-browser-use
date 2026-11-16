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
    headless: process.env.QUIET_TEST_HEADED !== "1",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  fixture = await createBrowserFixture();
  directory = await mkdtemp(join(tmpdir(), "quiet-browser-code-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function setup(html: string) {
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
    module,
    task,
    capability,
    page,
    tab: opened.tab!,
    async close() {
      await module.close();
      await context.close();
    },
  };
}

test("browser code retains JSON state on its own task tab and isolates other tabs and tasks", async () => {
  const s = await setup("<p>State fixture</p>");
  try {
    const first = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "state.count = (state.count || 0) + 1; return state.count;",
    });
    assert.equal(first.status, "succeeded", first.message);
    assert.equal(first.code!.output, 1);
    const second = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "state.count++; return state.count;",
    });
    assert.equal(second.code!.output, 2);
    const other = await s.capability.execute("browser_open", {
      identity: "owner",
      url: fixture.origin + "/help",
    });
    const otherResult = await s.capability.execute("browser_run", {
      tab: other.tab!,
      code: "return state.count || 0;",
    });
    assert.equal(otherResult.code!.output, 0);
    // The owner's account is held by the first task, so the separate one browses temporarily.
    const separate = s.module.bind(crypto.randomUUID(), ["temporary"]);
    const third = await separate.execute("browser_open", {
      identity: "temporary",
      url: fixture.origin + "/help",
    });
    const thirdResult = await separate.execute("browser_run", {
      tab: third.tab!,
      code: "return state.count || 0;",
    });
    assert.equal(thirdResult.code!.output, 0);
    const denied = await separate.execute("browser_run", { tab: s.tab, code: "state.count = 99;" });
    assert.equal(denied.status, "failed");
    const unchanged = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "return state.count;",
    });
    assert.equal(unchanged.code!.output, 2);
  } finally {
    await s.close();
  }
});

test("typing into a field that writes its value into the page's address completes", async () => {
  // A search box that keeps its query in the URL, as directories and shops do: each key updates
  // the address within the document while the fill is still typing.
  const s = await setup(
    `<input type="search" aria-label="Search" oninput="history.replaceState(null, '', '?query=' + encodeURIComponent(this.value))">`,
  );
  try {
    const typed = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "await page.getByRole('searchbox',{name:'Search',exact:true}).fill('France');",
    });
    assert.equal(typed.status, "succeeded", typed.message);
    assert.equal(await s.page.locator("input").inputValue(), "France");
    assert.equal(new URL(s.page.url()).searchParams.get("query"), "France");
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const field = observed.observation!.elements.find((element) => element.name === "Search")!;
    const retyped = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "fill", target: field.ref, text: "Paris" },
    });
    assert.equal(retyped.status, "succeeded", retyped.message);
    assert.equal(new URL(s.page.url()).searchParams.get("query"), "Paris");
  } finally {
    await s.close();
  }
});

test("a locator acts on its one visible match and says how many are visible otherwise", async () => {
  // A page keeps a hidden copy of its filter labels, as 4shared's sublevel titles are.
  const s = await setup(
    `<div style="display:none"><span>Duration</span></div><button onclick="document.querySelector('output').textContent='opened'">Duration</button><p>Sort</p><p>Sort</p><output></output>`,
  );
  try {
    const clicked = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "await page.getByText('Duration',{exact:true}).click();",
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "opened");
    const ambiguous = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "await page.getByText('Sort',{exact:true}).click();",
    });
    assert.equal(ambiguous.status, "failed");
    assert.match(ambiguous.message!, /matched 2, 2 of them visible/);
  } finally {
    await s.close();
  }
});

test("a locator finds its element again when the page re-renders it under the action", async () => {
  // Choosing a filter re-renders the result list and its controls, as single-page shops do.
  const s = await setup(
    `<button onclick="setTimeout(() => { const old = document.querySelector('#more'); const fresh = old.cloneNode(true); fresh.onclick = () => { document.querySelector('output').textContent = 'page 2'; }; old.replaceWith(fresh); }, 30)">Size L</button><button id="more">Next page</button><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: "await page.getByRole('button',{name:'Size L',exact:true}).click(); await page.getByRole('button',{name:'Next page',exact:true}).click();",
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("output").textContent(), "page 2");
  } finally {
    await s.close();
  }
});

test("browser code cannot redirect its injected browser capability to another tab", async () => {
  const s = await setup("<p>Selected tab content</p>");
  try {
    const other = await s.capability.execute("browser_open", {
      identity: "owner",
      url: fixture.origin + "/help",
    });
    assert.equal(other.status, "succeeded");
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `
      const result = await browser.observe({tab:${JSON.stringify(other.tab)}});
      return result.observation.text;
    `,
    });
    assert.equal(result.status, "failed", result.message);
    assert.match(result.code!.error ?? result.message ?? "", /another tab/);
  } finally {
    await s.close();
  }
});

test("browser code enforces its action budget across batched and individual calls", async () => {
  const s = await setup(
    `<button onclick="document.querySelector('output').textContent=Number(document.querySelector('output').textContent)+1">Increment</button><output>0</output>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `
      const initial = await browser.observe();
      const target = initial.observation.elements.find(e => e.name === 'Increment').ref;
      const completed = await browser.batch(Array.from({length:20}, () => ({type:'click',target})));
      const next = completed.observation.elements.find(e => e.name === 'Increment').ref;
      try { await browser.act({type:'click',target:next}); } catch {}
      return 'caught';
    `,
    });
    assert.equal(result.status, "failed", result.message);
    assert.equal(await s.page.locator("output").textContent(), "20");
    assert.match(result.code!.error ?? result.message ?? "", /budget|limit/i);
    assert.equal(
      result.code!.calls.find((call) => call.name === "browser_batch")!.batch!.completed,
      20,
    );
  } finally {
    await s.close();
  }
});

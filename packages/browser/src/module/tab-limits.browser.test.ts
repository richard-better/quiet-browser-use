import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { BrowserModule } from "../module";
import { MAX_TABS_PER_TASK, MAX_TABS_TOTAL } from "./task";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

async function harness() {
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-tab-limits-"));
  const module = new BrowserModule({
    sessions: testSessions({ temporaryContext: () => browser.newContext() }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const pages = () => browser.contexts().flatMap((context) => context.pages()).length;
  return {
    module,
    fixture,
    pages,
    contexts: () => browser.contexts().length,
    open(task: ReturnType<BrowserModule["bind"]>, n: number) {
      return task.execute("browser_open", {
        url: `${fixture.origin}/help?n=${n}`,
        identity: "temporary",
      });
    },
    async close() {
      await module.close();
      await browser.close();
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("finished tasks give back every context and page, however many open and finish", async () => {
  const h = await harness();
  try {
    assert.equal(h.contexts(), 0);
    for (let cycle = 0; cycle < 12; cycle++) {
      const id = `task-${cycle}`;
      const task = h.module.bind(id, ["temporary"]);
      for (let n = 0; n < 3; n++) {
        const opened = await h.open(task, n);
        assert.equal(opened.status, "succeeded", opened.message);
      }
      assert.equal(h.pages(), 3);
      await h.module.finish(id);
      await h.module.dispose(id);
      assert.equal(h.pages(), 0, `cycle ${cycle} left pages`);
      assert.equal(h.contexts(), 0, `cycle ${cycle} left a context`);
    }
  } finally {
    await h.close();
  }
});

test("a task that keeps opening pages closes its least recently used tab at the limit", async () => {
  const h = await harness();
  try {
    const task = h.module.bind("task", ["temporary"]);
    const first = await h.open(task, 0);
    let last = first;
    for (let n = 1; n < MAX_TABS_PER_TASK + 4; n++) {
      last = await h.open(task, n);
      assert.equal(last.status, "succeeded", last.message);
      assert.ok(h.pages() <= MAX_TABS_PER_TASK, `${h.pages()} pages open after open ${n}`);
    }
    assert.equal(h.pages(), MAX_TABS_PER_TASK);
    assert.match(last.message!, /Closed the least recently used tab/);
    const listed = await task.execute("browser_tabs", {});
    assert.equal(listed.tabs?.length, MAX_TABS_PER_TASK);
    assert.ok(!listed.tabs?.some((tab) => tab.id === first.tab), "the oldest tab was closed");
    assert.ok(
      listed.tabs?.some((tab) => tab.id === last.tab),
      "the newest tab is open",
    );
  } finally {
    await h.close();
  }
});

test("tasks together stay within the browser's tab limit", async () => {
  const h = await harness();
  try {
    const tasks = Array.from({ length: 6 }, (_, i) => h.module.bind(`task-${i}`, ["temporary"]));
    for (let n = 0; n < MAX_TABS_PER_TASK; n++)
      for (const task of tasks) assert.equal((await h.open(task, n)).status, "succeeded");
    assert.ok(h.pages() <= MAX_TABS_TOTAL, `${h.pages()} pages open`);
    assert.ok(h.pages() > MAX_TABS_PER_TASK, "tasks still keep several tabs each");
  } finally {
    await h.close();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { z } from "zod";
import {
  OwnerInputNotDispatchedError,
  resolveBrowserModelCall,
  type BrowserInput,
} from "@quietlabs/browser-contract";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { BrowserModule } from "../module";
import { createBrowserHost } from "../testing/http-host";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

/** Drives the host the way Quiet Runtime does: model tool names resolved, then sent over HTTP. */
async function harness() {
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  const agent = await browser.newContext();
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-tab-reuse-"));
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { agent }, temporaryContext: () => browser.newContext() }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "synthetic-tab-reuse-token-1234567890";
  const host = await createBrowserHost({
    module,
    token,
    identities: () => ["agent", "temporary"],
  });
  return {
    browser,
    fixture,
    module,
    /** The host's task for a run, to drive the module directly where request order matters. */
    async task(sessionId: string, runId: string) {
      const response = await fetch(`${host.origin}/runs/lookup`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId, runId }),
      });
      return z.object({ id: z.string() }).parse(await response.json()).id;
    },
    /** A run of the session; runs of one session share the browser the runtime retained. */
    run(sessionId: string, runId: string) {
      const capability = new BrowserServiceClient(host.origin, token).capability(sessionId, runId);
      return {
        capability,
        call(name: string, input: BrowserInput) {
          const resolved = resolveBrowserModelCall(name, input);
          return capability.execute(resolved.name, resolved.input);
        },
      };
    },
    async close() {
      await host.close();
      await module.close();
      await browser.close();
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const scrolls = (count: number, pixels: number) => `const statuses = [];
for (let i = 0; i < ${count}; i++) {
  const r = await browser.act({ type: "scroll", direction: "down", pixels: ${pixels} });
  statuses.push(r.status);
}
return { statuses };`;

test("opening an open page continues in its tab and newTab opens a separate copy", async () => {
  const h = await harness();
  try {
    const { call, capability } = h.run("session", "run");
    const url = `${h.fixture.origin}/article`;
    const open = (input: { [key: string]: BrowserInput } = {}) =>
      call("browser_manage", { operation: "open", url, identity: "temporary", ...input });
    const first = await open();
    const tab = first.tab!;
    const scrolled = await call("browser_run", { tab, code: scrolls(4, 800) });
    assert.equal(scrolled.status, "succeeded", scrolled.message);

    const again = await open();
    assert.equal(again.status, "succeeded", again.message);
    assert.equal(again.tab, tab);
    assert.match(again.message!, /already open/);
    const page = h.browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((item) => item.url() === url)!;
    assert.ok((await page.evaluate(() => scrollY)) > 0, "the tab kept its position");
    assert.equal((await open({ url: `${url}#Section_3` })).tab, tab);
    const listed = await call("browser_manage", { operation: "tabs" });
    assert.deepEqual(
      listed.tabs?.map(({ id, active }) => ({ id, active })),
      [{ id: tab, active: true }],
    );

    const separate = await open({ newTab: true });
    assert.equal(separate.status, "succeeded", separate.message);
    assert.notEqual(separate.tab, tab);
    assert.equal((await open()).tab, separate.tab, "the active copy is preferred");
    const agent = await call("browser_manage", { operation: "open", url, identity: "agent" });
    assert.ok(![tab, separate.tab].includes(agent.tab), "another identity is another browser");
    const both = await call("browser_manage", { operation: "tabs" });
    assert.deepEqual(
      both.tabs?.map(({ id, active }) => ({ id, active })),
      [
        { id: tab, active: false },
        { id: separate.tab, active: false },
        { id: agent.tab, active: true },
      ],
    );
    assert.deepEqual(
      (await capability.liveTabs()).tabs.map(({ id, active }) => ({ id, active })),
      both.tabs?.map(({ id, active }) => ({ id, active })),
      "the owner's viewer lists the same tabs",
    );
  } finally {
    await h.close();
  }
});

test("an open page the owner controls is named instead of opened again", async () => {
  const h = await harness();
  try {
    const { call, capability } = h.run("session", "run");
    const url = `${h.fixture.origin}/article`;
    const tab = (await call("browser_manage", { operation: "open", url })).tab!;
    const handoff = await capability.takeover(tab, "Owner took control from the live view.");

    const again = await call("browser_manage", { operation: "open", url });
    assert.equal(again.status, "needs_owner");
    assert.equal(again.tab, tab);
    assert.equal(again.handoff?.id, handoff.id);
    assert.match(again.message!, /owner still controls .*"reclaim"/);
    const listed = await call("browser_manage", { operation: "tabs" });
    assert.deepEqual(
      listed.tabs?.map(({ id, control }) => ({ id, control })),
      [{ id: tab, control: "owner" }],
    );
  } finally {
    await h.close();
  }
});

test("a later turn reconnecting to the session browser continues in its open tab", async () => {
  const h = await harness();
  try {
    const url = `${h.fixture.origin}/article`;
    // Quiet Runtime keeps the session's first run as its browser binding and reconnects to it.
    const earlier = h.run("session", "run");
    const tab = (await earlier.call("browser_manage", { operation: "open", url })).tab!;
    const later = h.run("session", "run");
    const listed = await later.call("browser_manage", { operation: "tabs" });
    assert.deepEqual(
      listed.tabs?.map(({ id, active }) => ({ id, active })),
      [{ id: tab, active: true }],
    );
    const reopened = await later.call("browser_manage", { operation: "open", url });
    assert.equal(reopened.tab, tab);
    const scrolled = await later.call("browser_run", { tab, code: scrolls(3, 700) });
    assert.equal(scrolled.status, "succeeded", scrolled.message);
    assert.equal((await later.call("browser_manage", { operation: "tabs" })).tabs?.length, 1);
  } finally {
    await h.close();
  }
});

type Run = ReturnType<Awaited<ReturnType<typeof harness>>["run"]>;

/** Opens the counter page in a new tab and hands it to the owner the way the agent does. */
async function handedOver(run: Run, url: string) {
  const opened = await run.call("browser_manage", { operation: "open", url, newTab: true });
  assert.equal(opened.status, "succeeded", opened.message);
  const tab = opened.tab!;
  const handoff = await run.call("browser_manage", {
    operation: "handoff",
    tab,
    reason: "Check this page",
  });
  assert.equal(handoff.status, "needs_owner");
  return { tab, generation: handoff.handoff!.generation };
}

/** Reads the counter page's button through the agent, which also proves Quiet controls the tab. */
async function clicks(run: Run, tab: string) {
  const read = await run.call("browser_run", {
    tab,
    code: 'return await page.getByRole("button").textContent();',
  });
  assert.equal(read.status, "succeeded", read.message);
  return read.code?.output;
}

test("the agent takes back a handed-over tab and stale owner input is not dispatched", async () => {
  const h = await harness();
  try {
    const run = h.run("session", "run");
    const { tab, generation } = await handedOver(run, `${h.fixture.origin}/counter`);
    const blocked = await run.call("browser_observe", { tab });
    assert.equal(blocked.status, "failed");
    assert.match(blocked.message!, /still controls .*"reclaim"/);
    assert.doesNotMatch(blocked.message!, /Return control to Quiet/);

    const view = await run.capability.liveFrame(tab);
    const reclaimed = await run.call("browser_manage", { operation: "reclaim", tab });
    assert.equal(reclaimed.status, "succeeded", reclaimed.message);
    assert.match(reclaimed.message!, /took back tab/);
    assert.equal(reclaimed.observation?.title, "Counter");
    const again = await run.call("browser_manage", { operation: "reclaim", tab });
    assert.equal(again.status, "failed");
    assert.match(again.message!, /nothing to reclaim/);

    const live = await run.capability.liveTabs();
    assert.deepEqual(live.handoffs, []);
    const state = live.tabs.find((value) => value.id === tab)!;
    assert.equal(state.control, "agent");
    assert.ok(state.generation > generation, "owner views of the handoff are stale");
    await assert.rejects(
      run.capability.liveInput(tab, generation, view.id, { type: "click", x: 20, y: 20 }),
      OwnerInputNotDispatchedError,
    );
    const clicked = await run.call("browser_run", {
      tab,
      code: 'await page.getByRole("button").click(); return await page.getByRole("button").textContent();',
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(clicked.code?.output, "Clicks 1", "only the agent's click landed");
  } finally {
    await h.close();
  }
});

test("the agent takes back a tab the owner took over or used, keeping the owner's input", async () => {
  const h = await harness();
  try {
    const run = h.run("session", "run");
    const url = `${h.fixture.origin}/counter`;
    const reclaim = async (tab: string) => {
      const result = await run.call("browser_manage", { operation: "reclaim", tab });
      assert.equal(result.status, "succeeded", result.message);
      const live = await run.capability.liveTabs();
      assert.equal(live.tabs.find((value) => value.id === tab)?.control, "agent");
      assert.equal(
        live.handoffs.some((handoff) => handoff.tab === tab),
        false,
      );
      return result;
    };

    // Take over on a tab Quiet already handed over.
    const handed = await handedOver(run, url);
    await run.capability.takeControl(handed.tab);
    await reclaim(handed.tab);

    // Take over on a tab Quiet controls.
    const opened = await run.call("browser_manage", { operation: "open", url, newTab: true });
    const takenOver = await run.capability.takeControl(opened.tab!);
    const frame = await run.capability.liveFrame(opened.tab!);
    await run.capability.liveInput(opened.tab!, takenOver.generation, frame.id, {
      type: "click",
      x: 20,
      y: 20,
    });
    assert.match((await reclaim(opened.tab!)).observation!.text, /Clicks 1/);
    await assert.rejects(
      run.capability.liveInput(opened.tab!, takenOver.generation, frame.id, {
        type: "click",
        x: 20,
        y: 20,
      }),
      OwnerInputNotDispatchedError,
    );
    assert.equal(await clicks(run, opened.tab!), "Clicks 1");

    // A key through the owner's snapshot view; the snapshot is stale afterwards.
    const pressed = await handedOver(run, url);
    const snapshot = await run.capability.ownerSnapshot(pressed.tab, pressed.generation);
    await run.capability.ownerInput(pressed.tab, pressed.generation, snapshot.id, {
      type: "press",
      key: "Tab",
    });
    await reclaim(pressed.tab);
    await assert.rejects(
      run.capability.ownerInput(pressed.tab, pressed.generation, snapshot.id, {
        type: "press",
        key: "Tab",
      }),
      OwnerInputNotDispatchedError,
    );
  } finally {
    await h.close();
  }
});

// Nine handoff and reclaim rounds on real pages, each observation waiting out the settle window:
// about 14 seconds on an idle machine.
test(
  "owner input and a racing reclaim are serialized and never interleave",
  { timeout: 60_000 },
  async () => {
    const h = await harness();
    try {
      const run = h.run("session", "run");
      const url = `${h.fixture.origin}/counter`;

      // The owner's click reaches the host first: it lands, then the reclaim behind it succeeds.
      const first = await handedOver(run, url);
      const task = await h.task("session", "run");
      const frame = await run.capability.liveFrame(first.tab);
      const click = h.module.liveInput(task, first.tab, first.generation, frame.id, {
        type: "click",
        x: 20,
        y: 20,
      });
      const reclaim = run.call("browser_manage", { operation: "reclaim", tab: first.tab });
      await click;
      const reclaimed = await reclaim;
      assert.equal(reclaimed.status, "succeeded", reclaimed.message);
      assert.match(reclaimed.observation!.text, /Clicks 1/);

      // Sent together over the host's HTTP interface, the reclaim always wins the tab; the owner's
      // click either landed before it or was not dispatched, and the page agrees.
      for (let round = 0; round < 4; round++) {
        const { tab, generation } = await handedOver(run, url);
        const view = await run.capability.liveFrame(tab);
        const [input, taken] = await Promise.allSettled([
          run.capability.liveInput(tab, generation, view.id, { type: "click", x: 20, y: 20 }),
          run.call("browser_manage", { operation: "reclaim", tab }),
        ]);
        assert.equal(taken.status, "fulfilled");
        assert.equal(taken.value.status, "succeeded", taken.value.message);
        if (input.status === "rejected") {
          assert.ok(input.reason instanceof OwnerInputNotDispatchedError);
          assert.match(taken.value.observation!.text, /Clicks 0/);
          assert.equal(await clicks(run, tab), "Clicks 0");
        } else {
          assert.match(taken.value.observation!.text, /Clicks 1/);
          assert.equal(await clicks(run, tab), "Clicks 1");
        }
      }

      // Typed text lands whole or not at all: never half typed after Quiet took the tab.
      for (let round = 0; round < 4; round++) {
        const opened = await run.call("browser_manage", {
          operation: "open",
          url: `${h.fixture.origin}/controls`,
          newTab: true,
        });
        const tab = opened.tab!;
        const focused = await run.call("browser_run", {
          tab,
          code: 'const editor = page.getByRole("textbox", { name: "Editor" }); await editor.fill(""); await editor.click();',
        });
        assert.equal(focused.status, "succeeded", focused.message);
        const { handoff } = await run.call("browser_manage", {
          operation: "handoff",
          tab,
          reason: "Type the message",
        });
        const view = await run.capability.liveFrame(tab);
        const text = "a message the owner types";
        const [input, taken] = await Promise.allSettled([
          run.capability.liveInput(tab, handoff!.generation, view.id, { type: "type", text }),
          run.call("browser_manage", { operation: "reclaim", tab }),
        ]);
        assert.equal(taken.status, "fulfilled");
        assert.equal(taken.value.status, "succeeded", taken.value.message);
        const value = await run.call("browser_run", {
          tab,
          code: 'return await page.getByRole("textbox", { name: "Editor" }).textContent();',
        });
        assert.equal(value.status, "succeeded", value.message);
        assert.equal(
          value.code?.output,
          input.status === "fulfilled" ? text : "",
          JSON.stringify(value),
        );
      }
    } finally {
      await h.close();
    }
  },
);

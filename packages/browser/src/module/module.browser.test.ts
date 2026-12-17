import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  BrowserModelContext,
  browserResultSchema,
  type BrowserResult,
} from "@quietlabs/browser-contract";
import { ARIA_PAGE_CHARACTERS } from "./observation/aria-observation";
import { browserModuleTests } from "../testing/module-tests";
import { signIn } from "../testing/sign-in";

const suite = browserModuleTests();
const { setup, tab, ref, open, measured } = suite;

test(
  "account discovery, verified authentication and correct account download through the public interface",
  { timeout: 15000 },
  async () => {
    const s = await setup();
    const taskId = crypto.randomUUID();
    const a = s.module.bind(taskId, ["owner"]);
    try {
      const opened = await open(a, "/");
      assert.ok(
        measured(opened).spans.some(
          (span) => span.stage === "navigation" && span.outcome === "completed",
        ),
      );
      assert.ok(measured(opened).spans.some((span) => span.stage === "observation"));
      const id = tab(opened);
      const accounts = await a.execute("browser_accounts", { tab: id });
      assert.deepEqual(
        accounts.accounts?.map((item) => item.id),
        ["work-account", "personal-account"],
      );
      assert.ok(!JSON.stringify(accounts).includes("fixture-work-9x"));
      assert.equal((await signIn(a, { tab: id })).status, "account_selection_required");
      const authenticated = await signIn(a, {
        tab: id,
        account: "work-account",
      });
      assert.equal(authenticated.status, "succeeded");
      assert.ok(
        measured(authenticated).spans.some(
          (span) => span.stage === "verification" && span.outcome === "completed",
        ),
      );
      assert.equal(authenticated.signedInAs, "work-account");
      assert.ok(!JSON.stringify(authenticated).includes("fixture-work-9x"));
      const [, downloaded] = await Promise.all([
        s.owner.pages()[0]!.waitForEvent("download"),
        a.execute("browser_act", {
          tab: id,
          action: { type: "click", target: ref(authenticated, "September invoice") },
        }),
      ]);
      assert.equal(downloaded.status, "succeeded");
      const completed = await a.execute("browser_tabs", {});
      assert.equal(completed.status, "succeeded");
      const artifact = completed.artifacts?.[0];
      assert.notEqual(artifact, undefined);
      assert.equal(
        (await s.module.readArtifact(taskId, artifact!.id)).toString(),
        "account,month,total\nwork@example.test,September,42\n",
      );
      assert.deepEqual(suite.fixture.events.at(-1), {
        account: "work@example.test",
        action: "download",
        document: "September",
      });
      await assert.rejects(
        s.module.readArtifact("unrelated-task", artifact!.id),
        new RegExp("not owned"),
      );
      await s.module.dispose(taskId);
    } finally {
      await s.close();
    }
  },
);

test(
  "trusted payment fill is origin-bound and never model-facing",
  { timeout: 15000 },
  async () => {
    const s = await setup();
    const taskId = crypto.randomUUID();
    const a = s.module.bind(taskId, ["owner"]);
    try {
      const opened = await open(a, "/payment");
      const id = tab(opened);
      const page = s.owner.pages()[0]!;
      await page.evaluate(() => {
        const echo = document.createElement("button");
        echo.id = "payment-echo";
        echo.textContent = "Confirm";
        echo.onclick = () => {
          document.title = "Confirmed";
        };
        document.body.append(echo);
        for (let index = 0; index < 18; index++) {
          const button = document.createElement("button");
          button.textContent = `Public BUSINESS ${index}`;
          document.body.append(button);
        }
      });
      const other = await open(a, "/payment?secondary=1");
      const otherId = tab(other);
      const otherPage = s.owner.pages()[1]!;
      await otherPage.evaluate(() => {
        document.title = "4242424242424242";
        const echo = document.createElement("p");
        echo.textContent = "4242 4242 4242 4242";
        document.body.append(echo);
      });
      const beforeCredential = await a.execute("browser_observe", {
        tab: otherId,
        screenshot: true,
      });
      assert.ok(beforeCredential.observation?.screenshot);
      await s.module.fillPaymentCredential(taskId, id, suite.fixture.origin, {
        type: "card",
        number: "4242424242424242",
        cvc: "123",
        exp_month: 12,
        exp_year: 2029,
        billing_address: { name: "Test Buyer", postal_code: "94015" },
      });
      const afterCredential = await a.execute("browser_observe", {
        tab: otherId,
        baseline: beforeCredential.observation!.id,
      });
      assert.equal(afterCredential.status, "succeeded", afterCredential.message);
      assert.equal(afterCredential.observation?.screenshot, undefined);
      assert.equal(JSON.stringify(afterCredential).includes("4242424242424242"), false);
      assert.equal(JSON.stringify(afterCredential).includes("4242 4242 4242 4242"), false);
      assert.equal(
        await page.locator('[autocomplete="cc-number"]').inputValue(),
        "4242424242424242",
      );
      await page.evaluate(() => {
        document.querySelector("#payment-echo")!.textContent = "Confirm 4242 4242 4242 4242";
      });
      const observed = await a.execute("browser_observe", { tab: id, screenshot: true });
      assert.equal(observed.status, "succeeded", observed.message);
      assert.equal(JSON.stringify(observed).includes("4242 4242 4242 4242"), false);
      assert.equal(JSON.stringify(observed).includes("4242424242424242"), false);
      assert.ok(
        observed.observation?.elements.some((element) => element.name === "Public BUSINESS 12"),
      );
      const confirmed = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: ref(observed, "Confirm [redacted]") },
      });
      assert.equal(confirmed.status, "succeeded", confirmed.message);
      assert.equal(await page.title(), "Confirmed");
      await page.evaluate(() => {
        document.querySelector("#payment-echo")!.textContent = "Changed 4242 4242 4242 4242";
        const fragments = document.createElement("section");
        fragments.id = "fragments";
        fragments.innerHTML =
          "<span>4242</span><span>4242</span><span>4242</span><span>4242</span><span>public</span>";
        document.body.append(fragments);
      });
      const stale = await a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: ref(observed, "Confirm [redacted]") },
      });
      assert.notEqual(stale.status, "succeeded");
      assert.equal(JSON.stringify(stale).includes("4242 4242 4242 4242"), false);
      const fragments = await a.execute("browser_run", {
        tab: id,
        code: "return await page.locator('#fragments span').allTextContents();",
      });
      assert.equal(fragments.status, "succeeded", fragments.message);
      assert.deepEqual(fragments.code?.output, [
        "[redacted]",
        "[redacted]",
        "[redacted]",
        "[redacted]",
        "public",
      ]);

      await assert.rejects(
        s.module.fillPaymentCredential(taskId, id, "https://other.example", {
          type: "card",
          number: "4242424242424242",
          cvc: "123",
          exp_month: 6,
          exp_year: 2029,
        }),
        /destination/,
      );
    } finally {
      await s.module.dispose(taskId);
      await s.close();
    }
  },
);
// Measures the action's own time against a budget, which the human pointer path would exceed.
test("an action's observation waits for the fetch it started, but not for a long poll", async () => {
  const s = await setup({ humanInput: false });
  try {
    const opened = await open(s.a, "/late-receipt");
    const id = tab(opened);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const started = performance.now();
    const saved = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: ref(opened, "Save") },
    });
    assert.equal(saved.status, "succeeded");
    assert.match(saved.observation!.text, /Saved as REF-710/);
    assert.ok(performance.now() - started < 1_000);
    assert.ok(measured(saved).spans.some((span) => span.stage === "settle"));
  } finally {
    await s.close();
  }
});

for (const adaptiveSettle of [false, true])
  test(`local and polling pages wait for new requests (adaptive ${adaptiveSettle})`, async () => {
    const s = await setup({ humanInput: false, adaptiveSettle });
    try {
      for (const [path, name, expected] of [
        ["/local-toggle", "Show", /Shown/],
        ["/delayed-request", "Save", /Saved as REF-710/],
        ["/late-receipt", "Save", /Saved as REF-710/],
        ["/polling", "Save", /Saved as REF-710/],
      ] as const) {
        const opened = await open(s.a, path);
        const result = await s.a.execute("browser_act", {
          tab: tab(opened),
          action: { type: "click", target: ref(opened, name) },
        });
        assert.match(result.observation!.text, expected);
      }
    } finally {
      await s.close();
    }
  });

for (const adaptiveSettle of [false, true])
  test(`an action's observation waits for the page to finish drawing (adaptive ${adaptiveSettle})`, async () => {
    const s = await setup({ humanInput: false, adaptiveSettle });
    try {
      for (const [path, name, expected] of [
        ["/chunked-results", "Search", /Result 6/],
        ["/timer-render", "Details", /Loaded details/],
      ] as const) {
        const opened = await open(s.a, path);
        const result = await s.a.execute("browser_act", {
          tab: tab(opened),
          action: { type: "click", target: ref(opened, name) },
        });
        assert.match(result.observation!.text, expected);
      }
    } finally {
      await s.close();
    }
  });

test("an action's settle does not wait for a spinner that never stops", async () => {
  const s = await setup({ humanInput: false, adaptiveSettle: true });
  try {
    const opened = await open(s.a, "/spinner");
    const shown = await s.a.execute("browser_act", {
      tab: tab(opened),
      action: { type: "click", target: ref(opened, "Show") },
    });
    assert.match(shown.observation!.text, /Shown/);
    const settles = measured(shown).spans.filter((span) => span.stage === "settle");
    assert.ok(settles[0]!.durationMilliseconds < 300, JSON.stringify(settles));
  } finally {
    await s.close();
  }
});

test("an action's result waits for the scrolling it started and warns when it does not stop", async () => {
  const s = await setup({ humanInput: false, adaptiveSettle: true });
  try {
    const opened = await open(s.a, "/scrolling");
    const id = tab(opened);
    const page = s.owner.pages().at(-1)!;
    for (const name of ["Smooth", "Scripted"]) {
      await page.evaluate(() => scrollTo(0, 0));
      const result = await s.a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: ref(opened, name) },
      });
      assert.equal(result.status, "succeeded");
      assert.doesNotMatch(result.message ?? "", /still scrolling/);
      const read = await page.evaluate(() => scrollY);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(read > 0, name);
      assert.equal(await page.evaluate(() => scrollY), read, name);
    }
    const ticker = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: ref(opened, "Ticker") },
    });
    assert.match(ticker.message ?? "", /still scrolling 1 s after the action/);
    // A scroller already moving before the input is not the input's effect.
    const started = performance.now();
    const noted = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: ref(opened, "Note") },
    });
    assert.doesNotMatch(noted.message ?? "", /still scrolling/);
    assert.ok(performance.now() - started < 900);
  } finally {
    await s.close();
  }
});

for (const delay of [0, 60, 300])
  test(`an action's result reads the page a click's script navigates to ${delay} ms later`, async () => {
    const s = await setup({ humanInput: false, adaptiveSettle: true });
    try {
      const opened = await open(s.a, `/script-navigation?delay=${delay}`);
      const result = await s.a.execute("browser_act", {
        tab: tab(opened),
        action: { type: "click", target: ref(opened, "Help") },
      });
      assert.equal(result.status, "succeeded", result.message);
      assert.match(result.observation!.text, /Invoice help/);
    } finally {
      await s.close();
    }
  });

test("an action's observation does not wait again for a network the action found quiet", async () => {
  const s = await setup({ humanInput: false });
  try {
    const opened = await open(s.a, "/local-toggle");
    const shown = await s.a.execute("browser_act", {
      tab: tab(opened),
      action: { type: "click", target: ref(opened, "Show") },
    });
    assert.equal(shown.status, "succeeded");
    assert.match(shown.observation!.text, /Shown/);
    const settles = measured(shown).spans.filter((span) => span.stage === "settle");
    assert.equal(settles.length, 2);
    // The action's own settle waits out the quiet window; the observation's finds it still quiet.
    assert.ok(settles[0]!.durationMilliseconds >= 90, JSON.stringify(settles));
    assert.ok(settles[1]!.durationMilliseconds < 30, JSON.stringify(settles));
  } finally {
    await s.close();
  }
});

for (const scenario of [
  { name: "asynchronous script", attribute: "async", delay: 500, batch: false },
  {
    name: "deferred script beyond the network quiet cap",
    attribute: "defer",
    delay: 1500,
    batch: false,
  },
  { name: "asynchronous script after a batch", attribute: "async", delay: 500, batch: true },
  {
    name: "DOMContentLoaded fetch",
    attribute: "defer",
    delay: 1500,
    batch: false,
    resultDelay: 300,
  },
  {
    name: "slow same-URL POST and DOMContentLoaded fetch",
    attribute: "defer",
    delay: 0,
    batch: false,
    resultDelay: 300,
    documentDelay: 1500,
  },
])
  test(`a submitted navigation observes its ${scenario.name} without resubmitting`, async () => {
    let submissions = 0;
    const site = createServer(async (request, response) => {
      if (request.url === "/result.js") {
        // The result renderer arrives after the document, as on a script-driven results page.
        await new Promise((resolve) => setTimeout(resolve, scenario.delay));
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(
          scenario.resultDelay
            ? 'addEventListener("DOMContentLoaded", () => fetch("/receipt").then(r => r.text()).then(text => { document.querySelector("output").textContent = text; }));'
            : 'document.querySelector("output").textContent = "Saved as REF-812";',
        );
        return;
      }
      if (request.url === "/receipt") {
        await new Promise((resolve) => setTimeout(resolve, scenario.resultDelay));
        response.end("Saved as REF-812");
        return;
      }
      response.setHeader("content-type", "text/html");
      if (request.method === "POST") {
        submissions++;
        if (scenario.documentDelay)
          await new Promise((resolve) => setTimeout(resolve, scenario.documentDelay));
        response.end(
          `<!doctype html><title>Submission result</title><h1>Result</h1><output></output><script ${scenario.attribute} src="/result.js"></script>`,
        );
      } else {
        response.end('<!doctype html><form method="post"><button>Submit once</button></form>');
      }
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const port = z.object({ port: z.number() }).parse(site.address()).port;
    const s = await setup();
    try {
      const opened = await s.a.execute("browser_open", {
        url: `http://127.0.0.1:${port}`,
        identity: "owner",
      });
      const action = { type: "click", target: ref(opened, "Submit once") };
      const saved = await s.a.execute(
        scenario.batch ? "browser_batch" : "browser_act",
        scenario.batch ? { tab: tab(opened), actions: [action] } : { tab: tab(opened), action },
      );
      assert.equal(saved.status, "succeeded", saved.message);
      assert.match(saved.observation!.text, /Saved as REF-812/);
      assert.equal(submissions, 1);
    } finally {
      await s.close();
      await new Promise<void>((resolve, reject) =>
        site.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

for (const scenario of [
  {
    name: "a document whose body never ends",
    html: (response: ServerResponse) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.write("<!doctype html><title>Stay</title><h1>Booking results</h1><p>Partial</p>");
    },
  },
  {
    name: "a parser-blocking script that never loads",
    html: (response: ServerResponse) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<!doctype html><title>Stay</title><h1>Booking results</h1><script src="/hang.js"></script><p>After</p>',
      );
    },
  },
])
  test(`a page that never finishes loading is observed after a short wait: ${scenario.name}`, async () => {
    const open: ServerResponse[] = [];
    const site = createServer((request, response) => {
      open.push(response);
      if (request.url === "/hang.js") return;
      if (request.url === "/next") {
        response.setHeader("content-type", "text/html");
        response.end("<!doctype html><title>Next</title><h1>Next page</h1>");
        return;
      }
      scenario.html(response);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const port = z.object({ port: z.number() }).parse(site.address()).port;
    const s = await setup();
    try {
      const started = performance.now();
      const opened = await s.a.execute("browser_open", {
        url: `http://127.0.0.1:${port}`,
        identity: "owner",
      });
      const elapsed = performance.now() - started;
      assert.equal(opened.status, "succeeded", opened.message);
      assert.match(opened.observation!.text, /Booking results/);
      assert.ok(elapsed < 10_000, `observing took ${Math.round(elapsed)} ms`);
      // The tab is usable afterwards, and its next document replaces the unfinished one.
      const next = await s.a.execute("browser_open", {
        url: `http://127.0.0.1:${port}/next`,
        identity: "owner",
      });
      assert.match(next.observation!.text, /Next page/);
    } finally {
      await s.close();
      for (const response of open) response.destroy();
      await new Promise<void>((resolve) => site.close(() => resolve()));
    }
  });

test("covered field is rejected without changing either input", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/covered");
    const result = await s.a.execute("browser_act", {
      tab: tab(opened),
      action: { type: "fill", target: ref(opened, "Intended"), text: "WRONG" },
    });
    assert.equal(result.status, "failed");
    // The failure names what covers the field, so the model can close it.
    assert.match(result.message ?? "", /covered by <input id="overlay"/);
    assert.ok(
      measured(result).spans.some(
        (span) => span.stage === "actionability" && span.outcome === "failed",
      ),
    );
    assert.deepEqual(
      await s.owner
        .pages()[0]!
        .locator("input")
        .evaluateAll((nodes) =>
          nodes.map((node) => (node instanceof HTMLInputElement ? node.value : null)),
        ),
      ["", ""],
    );
  } finally {
    await s.close();
  }
});
test("contenteditable works; readonly and disabled fields reject mutation", async () => {
  const s = await setup();
  try {
    let state = await open(s.a, "/controls");
    const id = tab(state);
    state = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "fill", target: ref(state, "Editor"), text: "after" },
    });
    assert.equal(state.status, "succeeded");
    assert.equal(
      await s.owner.pages()[0]!.getByRole("textbox", { name: "Editor" }).innerText(),
      "after",
    );
    for (const name of ["Readonly", "Disabled"]) {
      state = await s.a.execute("browser_observe", { tab: id });
      assert.equal(
        (
          await s.a.execute("browser_act", {
            tab: id,
            action: { type: "fill", target: ref(state, name), text: "WRONG" },
          })
        ).status,
        "failed",
      );
      assert.equal(await s.owner.pages()[0]!.getByLabel(name, { exact: true }).inputValue(), "");
    }
  } finally {
    await s.close();
  }
});
test("old references and references from another task cannot act", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/controls");
    const id = tab(opened);
    const target = ref(opened, "Message");
    assert.ok(opened.observation!.id.length <= 16);
    assert.ok(opened.observation!.elements.every((element) => element.ref.length <= 20));
    const b = s.module.bind(crypto.randomUUID(), ["owner"]);
    assert.equal((await b.execute("browser_observe", { tab: id })).status, "failed");
    assert.equal(
      (await b.execute("browser_act", { tab: id, action: { type: "fill", target, text: "WRONG" } }))
        .status,
      "failed",
    );
    const reloaded = await s.a.execute("browser_act", { tab: id, action: { type: "reload" } });
    assert.equal(reloaded.status, "succeeded", reloaded.message);
    assert.equal(
      (
        await s.a.execute("browser_act", {
          tab: id,
          action: { type: "fill", target, text: "WRONG" },
        })
      ).status,
      "failed",
    );
    assert.equal(await s.owner.pages()[0]!.getByLabel("Message").inputValue(), "");
    const otherTab = await open(s.a, "/controls?task=other");
    const crossTab = await s.a.execute("browser_act", {
      tab: tab(otherTab),
      action: { type: "fill", target: ref(reloaded, "Message"), text: "WRONG" },
    });
    assert.equal(crossTab.status, "failed");
    assert.equal(await s.owner.pages()[0]!.getByLabel("Message").inputValue(), "");
  } finally {
    await s.close();
  }
});
test("independent tabs run concurrently and popup belongs only to opener task", async () => {
  const s = await setup();
  try {
    // An account is held by one task at a time, so the second task browses as the agent.
    const b = s.module.bind(crypto.randomUUID(), ["agent"]);
    const [left, right] = await Promise.all([
      open(s.a, "/controls?task=a"),
      b.execute("browser_open", {
        url: suite.fixture.origin + "/controls?task=b",
        identity: "agent",
      }),
    ]);
    for (const result of [left, right])
      assert.equal(measured(result).spans.filter((span) => span.stage === "navigation").length, 1);
    const [aResult, bResult] = await Promise.all([
      s.a.execute("browser_act", {
        tab: tab(left),
        action: { type: "fill", target: ref(left, "Message"), text: "ALPHA" },
      }),
      b.execute("browser_act", {
        tab: tab(right),
        action: { type: "fill", target: ref(right, "Message"), text: "BETA" },
      }),
    ]);
    assert.equal(aResult.status, "succeeded");
    assert.equal(bResult.status, "succeeded");
    for (const result of [aResult, bResult]) {
      const timing = measured(result);
      assert.equal(timing.spans.filter((span) => span.stage === "action").length, 1);
      assert.equal(timing.spans.filter((span) => span.stage === "navigation").length, 0);
      assert.ok(!JSON.stringify(timing).includes("ALPHA"));
      assert.ok(!JSON.stringify(timing).includes("BETA"));
    }
    assert.deepEqual(
      await Promise.all(
        [
          { id: "a", context: s.owner },
          { id: "b", context: s.agent },
        ].map(({ id, context }) =>
          context
            .pages()
            .find((page) => new URL(page.url()).searchParams.get("task") === id)!
            .getByLabel("Message")
            .inputValue(),
        ),
      ),
      ["ALPHA", "BETA"],
    );
    const popup = s.owner
      .pages()
      .find((page) => new URL(page.url()).searchParams.get("task") === "a")!
      .waitForEvent("popup", { timeout: 5000 });
    const clicked = await s.a.execute("browser_act", {
      tab: left.tab!,
      action: { type: "click", target: ref(aResult, "Open help") },
    });
    await popup;
    assert.equal(clicked.status, "succeeded");
    const tabs = (await s.a.execute("browser_tabs", {})).tabs ?? [];
    assert.equal(tabs.length, 2);
    // The pop-up names the tab that opened it, so a task can tell its own tabs from others.
    assert.deepEqual(
      tabs.map((entry) => entry.opener),
      [undefined, tab(left)],
    );
    assert.equal((await b.execute("browser_tabs", {})).tabs?.length, 1);
  } finally {
    await s.close();
  }
});
test("handoff pauses operations and resume requires fresh references", async () => {
  const s = await setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["owner"]);
  try {
    const opened = await open(a, "/controls");
    const id = tab(opened);
    const oldRef = ref(opened, "Message");
    assert.equal(
      (await a.execute("browser_handoff", { tab: id, reason: "Owner authentication" })).status,
      "needs_owner",
    );
    assert.deepEqual(s.handoffs, [id]);
    assert.equal(
      (
        await a.execute("browser_act", {
          tab: id,
          action: { type: "fill", target: oldRef, text: "WRONG" },
        })
      ).status,
      "failed",
    );
    const fresh = await s.module.resume(taskId, id);
    assert.equal(
      (
        await a.execute("browser_act", {
          tab: id,
          action: { type: "fill", target: oldRef, text: "WRONG" },
        })
      ).status,
      "failed",
    );
    const target = fresh.elements.find((item) => item.name === "Message")!.ref;
    assert.equal(
      (
        await a.execute("browser_act", {
          tab: id,
          action: { type: "fill", target, text: "RESUMED" },
        })
      ).status,
      "succeeded",
    );
  } finally {
    await s.close();
  }
});

test("handoff waits for dispatched work and rejects already queued agent work", async () => {
  const s = await setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["owner"]);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const opened = await open(a, "/controls");
    const id = tab(opened);
    await s.owner.route(suite.fixture.origin + "/help", async (route) => {
      entered.resolve();
      await release.promise;
      await route.continue();
    });
    const inFlight = a.execute("browser_act", {
      tab: id,
      action: { type: "navigate", url: suite.fixture.origin + "/help" },
    });
    await entered.promise;
    const queued = a.execute("browser_act", {
      tab: id,
      action: { type: "fill", target: ref(opened, "Message"), text: "MUST NOT RUN" },
    });
    const handoff = a.execute("browser_handoff", { tab: id, reason: "Owner takes over" });
    assert.equal(s.handoffs.length, 0);
    release.resolve();
    await inFlight;
    assert.equal((await queued).status, "failed");
    assert.equal((await handoff).status, "needs_owner");
    assert.deepEqual(s.handoffs, [id]);
    assert.equal((await a.execute("browser_observe", { tab: id })).status, "failed");
  } finally {
    release.resolve();
    await s.close();
  }
});

test("identity grants and temporary authentication are enforced by the module", async () => {
  const s = await setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["temporary"]);
  try {
    assert.equal((await open(a, "/")).status, "failed");
    const opened = await a.execute("browser_open", {
      identity: "temporary",
      url: suite.fixture.origin,
    });
    const id = tab(opened);
    assert.deepEqual((await a.execute("browser_accounts", { tab: id })).accounts, []);
    assert.equal((await signIn(a, { tab: id, account: "work-account" })).status, "failed");
    await s.module.dispose(taskId);
  } finally {
    await s.close();
  }
});

test("account identity is reverified after an external page change", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/");
    const id = tab(opened);
    assert.equal((await signIn(s.a, { tab: id, account: "work-account" })).status, "succeeded");
    assert.equal((await s.a.execute("browser_accounts", { tab: id })).signedInAs, "work-account");
    await s.owner
      .pages()[0]!
      .locator("#account")
      .evaluate((node) => {
        node.textContent = "personal@example.test";
      });
    assert.equal((await s.a.execute("browser_accounts", { tab: id })).signedInAs, null);
  } finally {
    await s.close();
  }
});

test("authentication never retargets replacement form fields after filling starts", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/");
    await s.owner
      .pages()[0]!
      .getByLabel("Email")
      .evaluate((node) => {
        node.addEventListener(
          "input",
          () => {
            const form = node.closest("form");
            if (form) form.replaceWith(form.cloneNode(true));
          },
          { once: true },
        );
      });
    const result = await signIn(s.a, {
      tab: tab(opened),
      account: "work-account",
    });
    assert.equal(result.status, "uncertain");
    assert.equal(await s.owner.pages()[0]!.getByLabel("Password").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("observed anchors expose destinations when their roles are menuitem or button", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/controls");
    const id = tab(opened);
    const page = s.owner.pages()[0]!;
    await page.setContent(`
      <a role="menuitem" href="/ticket-help"><p>Read the guide</p></a>
      <a href="/ticket">Ordinary link</a>
      <a role="paragraph" href="/controls?inline=1">Inline anchor text</a>
      <a role="button" href="/hidden" hidden>Hidden link</a>
      <iframe title="Actions" srcdoc="<a role='button' href='/controls?from=frame'>Frame destination</a>"></iframe>
    `);
    // The compact page leaves a named link's address out and keeps a nameless one's; a full read
    // shows them all.
    const compact = await s.a.execute("browser_observe", { tab: id });
    assert.doesNotMatch(compact.observation!.text, /\/url: \/ticket\n/);
    assert.match(compact.observation!.text, /\/url: "\/ticket-help"/);
    const observed = await s.a.execute("browser_observe", { tab: id, full: true });
    assert.equal(observed.status, "succeeded", observed.message);
    assert.doesNotMatch(observed.observation!.text, /\/hidden/);
    assert.equal(observed.observation!.text.match(/\/url: \/ticket\n/g)?.length, 1);
    assert.match(
      observed.observation!.text,
      /paragraph \[ref=[^\]]+\][^\n]*: Inline anchor text\n\s+- \/url: "\/controls\?inline=1"/,
    );
    const menu = compact.observation!.elements.find((element) => element.role === "menuitem")!;
    const menuRead = await s.a.execute("browser_observe", {
      tab: id,
      target: menu.ref,
      full: true,
    });
    assert.match(menuRead.observation!.text, /menuitem/);
    assert.match(menuRead.observation!.text, /\/url: "?\/ticket-help"?/);
    const frame = compact.observation!.elements.find(
      (element) => element.name === "Frame destination",
    )!;
    assert.equal(frame.role, "button");
    const frameRead = await s.a.execute("browser_observe", {
      tab: id,
      target: frame.ref,
      full: true,
    });
    assert.match(frameRead.observation!.text, /\/url: "?\/controls\?from=frame"?/);
    const clicked = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: menu.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(page.url(), `${suite.fixture.origin}/ticket-help`);
    assert.match(clicked.observation!.text, /Billing support/);
  } finally {
    await s.close();
  }
});

test("compact observations page through long content and controls without stale retargeting", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/controls");
    const id = tab(opened);
    await s.owner
      .pages()[0]!
      .setContent(
        `<main>${Array.from({ length: 145 }, (_, i) => `<p>${"Useful article text. ".repeat(30)}</p><button onclick="this.textContent='Chosen ${i}'">Choice ${i}</button>`).join("")}<p>END OF ARTICLE</p></main>`,
      );
    let state = await s.a.execute("browser_observe", { tab: id });
    assert.ok(state.observation);
    let lastControlPage = 0;
    let text = "";
    const remainingPages: number[] = [];
    const checkPage = (result: BrowserResult) => {
      const observation = browserResultSchema.parse(result).observation!;
      remainingPages.push(observation.omitted?.pages ?? 0);
      const lines = result.observation!.text.split("\n");
      // A page stays near the page size; the ref tags added after paging make it a little longer.
      assert.ok(result.observation!.text.length <= ARIA_PAGE_CHARACTERS * 1.25);
      for (const element of result.observation!.elements)
        assert.ok(
          lines.some(
            (line) => line.includes(`[ref=${element.ref}]`) && line.includes(element.name),
          ),
        );
      text += result.observation!.text;
    };
    checkPage(state);
    const first = ref(state, "Choice 0");
    const second = ref(state, "Choice 1");
    const names = state.observation.elements.map((item) => item.name);
    for (
      let page = state.observation.nextPage;
      page !== undefined;
      page = state.observation?.nextPage
    ) {
      assert.ok(page < 10);
      state = await s.a.execute("browser_observe", { tab: id, page });
      assert.equal(state.status, "succeeded");
      checkPage(state);
      if (state.observation!.elements.some((item) => item.name === "Choice 144"))
        lastControlPage = page;
      names.push(...state.observation!.elements.map((item) => item.name));
    }
    assert.deepEqual(
      remainingPages,
      remainingPages.map((_, index) => remainingPages.length - index - 1),
    );
    assert.ok(lastControlPage > 0);
    assert.ok(text.includes("END OF ARTICLE"));
    assert.equal(new Set(names).size, 145);
    // Reading later pages leaves a ref from the first page bound to the control it named.
    const chosen = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: first },
    });
    assert.equal(chosen.status, "succeeded", chosen.message);
    assert.equal(
      await s.owner.pages()[0]!.getByRole("button", { name: "Chosen 0", exact: true }).count(),
      1,
    );
    // The document is the same, so a ref from before the click still names its control.
    const again = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: second },
    });
    assert.equal(again.status, "succeeded", again.message);
    assert.equal(
      await s.owner.pages()[0]!.getByRole("button", { name: "Chosen 1", exact: true }).count(),
      1,
    );
    state = await s.a.execute("browser_observe", { tab: id, page: lastControlPage });
    const selected = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "click", target: ref(state, "Choice 144") },
    });
    assert.equal(selected.status, "succeeded");
    assert.equal(
      await s.owner.pages()[0]!.getByRole("button", { name: "Chosen 144", exact: true }).count(),
      1,
    );
  } finally {
    await s.close();
  }
});

test("unchanged observations retain text for unseen model baselines and actionable references", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/controls");
    const id = tab(opened);
    const context = new BrowserModelContext();
    const selected = await s.a.execute("browser_run", {
      tab: id,
      code: "await browser.observe();return {ready:true};",
    });
    assert.equal(selected.status, "succeeded", selected.message);
    assert.ok(context.present(selected).observation?.contentOmitted);
    // Code read the page as it was opened, so the page is unchanged from that first read, which
    // this model context never received.
    assert.equal(selected.observation?.textUnchangedFrom, opened.observation?.id);
    const observed = await s.a.execute("browser_observe", { tab: id });
    assert.equal(observed.observation?.text, opened.observation?.text);
    assert.equal(observed.observation?.textUnchangedFrom, opened.observation?.id);
    assert.equal(ref(observed, "Message"), ref(opened, "Message"));
    assert.equal(context.present(observed).observation?.text, opened.observation?.text);
    const again = await s.a.execute("browser_observe", { tab: id });
    assert.equal(again.observation?.textUnchangedFrom, opened.observation?.id);
    assert.equal(context.present(again).observation?.text, undefined);
    assert.equal(
      new BrowserModelContext().present(again).observation?.text,
      opened.observation?.text,
    );
    context.reset();
    assert.equal(context.present(again).observation?.text, opened.observation?.text);
    // full:true reads the snapshot as the page gives it, which is never suppressed.
    const full = await s.a.execute("browser_observe", { tab: id, full: true });
    assert.match(full.observation!.text, /link "Open help" \[ref=[^\]]+\] \[cursor=pointer\]/);
    assert.doesNotMatch(opened.observation!.text, /cursor=pointer/);
    assert.equal(full.observation?.textUnchangedFrom, undefined);
    assert.equal(
      (await s.a.execute("browser_observe", { tab: id, full: true })).observation
        ?.textUnchangedFrom,
      undefined,
    );
    // Nothing happened on the page since it was opened, so the refs delivered then still act.
    const filled = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "fill", target: ref(opened, "Message"), text: "Changed content" },
    });
    assert.equal(filled.status, "succeeded");
    assert.ok(filled.observation?.text.includes("Changed content"));
    assert.equal(filled.observation?.textUnchangedFrom, undefined);
  } finally {
    await s.close();
  }
});

test("a sign-in fills only through an approved target, and the model sees no revision", async () => {
  const s = await setup();
  const a = s.module.bind(crypto.randomUUID(), ["owner"]);
  try {
    const id = tab(await open(a, "/"));
    const listed = await a.execute("browser_accounts", { tab: id });
    assert.deepEqual(Object.keys(listed.accounts![0]!).sort(), [
      "access",
      "id",
      "label",
      "username",
    ]);
    const refused = await a.execute("browser_authenticate", { tab: id, account: "work-account" });
    assert.equal(refused.status, "failed");
    assert.equal(await s.owner.pages()[0]!.getByLabel("Password").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("an approved fill is refused when the login or the page changed", async () => {
  const s = await setup();
  const a = s.module.bind(crypto.randomUUID(), ["owner"]);
  try {
    const opened = await open(a, "/");
    const id = tab(opened);
    const { loginTarget } = await a.execute("browser_login_target", {
      tab: id,
      account: "work-account",
    });
    assert.ok(loginTarget);
    const { account, origin } = loginTarget;
    const staleRevision = await a.execute("browser_fill_login", {
      tab: id,
      target: { account, origin, revision: "an-older-revision" },
    });
    assert.equal(staleRevision.status, "failed");
    const otherOrigin = await a.execute("browser_fill_login", {
      tab: id,
      target: { account, origin: "https://elsewhere.example.test", revision: "r1" },
    });
    assert.equal(otherOrigin.status, "failed");
    const otherAccount = await a.execute("browser_fill_login", {
      tab: id,
      target: { account: "no-such-login", origin, revision: "r1" },
    });
    assert.equal(otherAccount.status, "failed");
    assert.equal(await s.owner.pages()[0]!.getByLabel("Password").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("a login changed while the sign-in form is still blocked is never typed", async () => {
  const s = await setup();
  const a = s.module.bind(crypto.randomUUID(), ["owner"]);
  try {
    const id = tab(await open(a, "/"));
    const { loginTarget } = await a.execute("browser_login_target", {
      tab: id,
      account: "work-account",
    });
    assert.ok(loginTarget);
    const page = s.owner.pages()[0]!;
    await page.evaluate(() => {
      const cover = document.createElement("div");
      cover.id = "cover";
      cover.style.cssText = "position:fixed;inset:0;z-index:9999";
      document.body.append(cover);
    });
    const { account, origin, revision } = loginTarget;
    const fill = a.execute("browser_fill_login", {
      tab: id,
      target: { account, origin, revision },
    });
    await page.waitForTimeout(300);
    suite.fixture.setLoginRevision("r2");
    await page.evaluate(() => document.getElementById("cover")?.remove());
    const result = await fill;
    assert.equal(result.status, "failed");
    assert.match(result.message ?? "", /changed since it was approved/);
    assert.equal(await page.getByLabel("Password").inputValue(), "");
  } finally {
    suite.fixture.setLoginRevision("r1");
    await s.close();
  }
});

test("a login changed after username entry is refused before password entry", async () => {
  const changed = createServer((_request, response) => {
    suite.fixture.setLoginRevision("r2");
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.end("changed");
  });
  await new Promise<void>((resolve) => changed.listen(0, "127.0.0.1", resolve));
  const port = z.object({ port: z.number() }).parse(changed.address()).port;
  const s = await setup();
  const a = s.module.bind(crypto.randomUUID(), ["owner"]);
  try {
    const id = tab(await open(a, "/"));
    const { loginTarget } = await a.execute("browser_login_target", {
      tab: id,
      account: "work-account",
    });
    assert.ok(loginTarget);
    const page = s.owner.pages()[0]!;
    await page.getByLabel("Email").evaluate((field, endpoint) => {
      field.addEventListener(
        "input",
        () => {
          // Finish the owner's change before the input event returns to the browser driver.
          const request = new XMLHttpRequest();
          request.open("GET", endpoint, false);
          request.send();
        },
        { once: true },
      );
    }, `http://127.0.0.1:${port}`);
    const { account, origin, revision } = loginTarget;
    const result = await a.execute("browser_fill_login", {
      tab: id,
      target: { account, origin, revision },
    });
    assert.equal(result.status, "uncertain");
    assert.match(result.message ?? "", /Sign-in was interrupted/);
    assert.equal(await page.getByLabel("Email").inputValue(), "work@example.test");
    assert.equal(await page.getByLabel("Password").inputValue(), "");
  } finally {
    suite.fixture.setLoginRevision("r1");
    await s.close();
    await new Promise<void>((resolve) => changed.close(() => resolve()));
  }
});

test("a polling page returns local changes early and still waits for the save request", async () => {
  const s = await setup({ humanInput: false });
  try {
    const opened = await open(s.a, "/polling");
    const id = tab(opened);
    const click = (name: string) =>
      s.a.execute("browser_act", {
        tab: id,
        action: { type: "click", target: ref(opened, name) },
      });
    const shown = await click("Show");
    assert.match(shown.observation!.text, /Shown/);
    const saved = await click("Save");
    assert.match(saved.observation!.text, /Saved as REF-710/);
    const elapsed = measured(shown)
      .spans.filter((span) => span.stage === "settle")
      .reduce((ms, span) => ms + span.durationMilliseconds, 0);
    assert.ok(elapsed < 400, `settling took ${elapsed} ms`);
    const wait = await s.a.execute("browser_act", {
      tab: id,
      action: { type: "wait", settle: true, timeoutMs: 350 },
    });
    assert.match(wait.message ?? "", /did not settle/u);
  } finally {
    await s.close();
  }
});

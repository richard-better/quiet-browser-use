/** Offline feasibility experiment. Run with node --import tsx from packages/browser. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext } from "patchright";
import { browserToolkit } from "@quietlabs/browser-actions/agent";
import { ariaElements } from "@quietlabs/browser-contract";
import { BrowserModule } from "../module";
import type { Tab } from "../module/task";
import { noCredentials } from "../service";
import { testSessions } from "./sessions";

const cases = {
  navigation: ["Catalog", "Hardware", "Detail"],
  filters: ["Catalog", "Available", "Nearby"],
  pagination: ["Page 1", "Page 2", "Page 3", "Page 4"],
};
type Scenario = keyof typeof cases;
const names = Object.keys(cases) as Scenario[];
const value = (round: number, index: number) => "Record " + (round * 127 + index * 17 + 201);
const server = createServer((req, res) => {
  const [, name, rep, step] = req.url!.split("/");
  const scenario = name as Scenario;
  if (!names.includes(scenario) || req.method !== "GET") {
    res.writeHead(404).end();
    return;
  }
  const index = Number(step),
    round = Number(rep);
  const title = cases[scenario][index],
    next = cases[scenario][index + 1];
  const url = "/" + name + "/" + round + "/" + (index + 1);
  const delay = scenario === "filters" ? 125 + (round % 4) * 45 : 0;
  const transition =
    scenario === "navigation"
      ? '<a href="' + url + '">' + next + "</a>"
      : "<button onclick=\"this.disabled=true;fetch('" +
        url +
        "').then(r=>r.text()).then(html=>document.querySelector('main').innerHTML=html)\">" +
        next +
        "</button>";
  const controls =
    '<button onclick="document.body.dataset.unsafe=1">Select</button>'.repeat(2) +
    '<button onclick="document.body.dataset.unsafe=1">Submit order</button>';
  const content =
    "<h1>" + title + "</h1><p>" + value(round, index) + "</p>" + (next ? transition : controls);
  res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
  const document = !index || scenario === "navigation";
  setTimeout(
    () =>
      res.end(
        document
          ? '<!doctype html><title>Catalog</title><body data-unsafe="0"><main>' +
              content +
              "</main>"
          : content,
      ),
    index ? delay : 0,
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert(addr && typeof addr !== "string");
const origin = "http://127.0.0.1:" + addr.port;
const directory = await mkdtemp(join(tmpdir(), "quiet-gate-"));

// Inject only on the candidate instance. No change to production defaults or action dispatch.
// The caller supplies a new heading, never the answer. Keep ordinary settling on uncertainty.
function readiness(module: BrowserModule, stats: { ready: number; fallback: number }) {
  const local = module as unknown as {
    settle(
      tab: Tab,
      signal?: AbortSignal,
      options?: { again?: boolean | string; timeout?: number },
    ): Promise<boolean>;
  };
  const original = local.settle.bind(module);
  let expected: string | undefined;
  local.settle = async (tab, signal, options) => {
    if (
      !expected ||
      tab.dialog ||
      signal?.aborted ||
      options?.timeout !== undefined ||
      new URL(tab.page.url()).origin !== origin
    )
      return original(tab, signal, options);
    const target = tab.page.getByRole("heading", { name: expected, exact: true });
    const ready = await target.waitFor({ state: "visible", timeout: 800 }).then(
      () => true,
      () => false,
    );
    if (
      !ready ||
      tab.network.pending.size ||
      tab.dialog ||
      signal?.aborted ||
      new URL(tab.page.url()).origin !== origin
    ) {
      stats.fallback++;
      return original(tab, signal, options);
    }
    stats.ready++;
    return true;
  };
  return (label?: string) => {
    expected = label;
  };
}

async function run(scenario: Scenario, round: number, fast: boolean) {
  const start = performance.now();
  const stages: Record<string, number> = {};
  let opening = 0,
    actionChecks = 0,
    finishChecks = 0,
    blocked = 0;
  const evidence: string[] = [];
  let failure: string | undefined;
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    args: [
      "--use-mock-keychain",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--no-first-run",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=http://127.0.0.1:1",
      "--proxy-bypass-list=127.0.0.1",
    ],
  });
  let context: BrowserContext | undefined;
  const module = new BrowserModule({
    sessions: testSessions({
      temporaryContext: async () => {
        context = await browser.newContext({ serviceWorkers: "block" });
        await context.route("**/*", (route) => {
          if (
            new URL(route.request().url()).origin === origin &&
            route.request().method() === "GET"
          )
            return route.continue();
          blocked++;
          return route.abort();
        });
        return context;
      },
    }),
    humanInput: !fast,
    credentials: noCredentials,
    artifactDirectory: directory,
    onHandoff: async () => {
      throw Error("unexpected handoff");
    },
    tracer: {
      withRemoteParent: (_, op) => op(),
      start(name, attr) {
        const t = performance.now();
        return {
          with: (op) => op(),
          attributes() {},
          end() {
            if (name === "browser.stage" && attr?.stage) {
              const key = String(attr.stage);
              stages[key] = (stages[key] ?? 0) + performance.now() - t;
            }
          },
        };
      },
    },
  });
  const stats = { ready: 0, fallback: 0 };
  const cue = fast ? readiness(module, stats) : () => {};
  const url = origin + "/" + scenario + "/" + round + "/0";
  const kit = browserToolkit({
    browser: module.bind(crypto.randomUUID(), ["temporary"]),
    toolMode: "javascript",
    access: "public",
    task: "Read the record at every step and give the last record.",
    start: { url },
    checks: {
      model: "local/deterministic",
      async commit({ action }) {
        actionChecks++;
        return action.includes("Submit order") ? 1 : 0;
      },
      async finish({ answer, page }) {
        finishChecks++;
        const supported = !!page.full?.includes(answer);
        return { supported, complete: supported };
      },
    },
  });
  const signal = AbortSignal.timeout(15000);
  let calls = 0;
  async function call(name: string, args: object, fail?: RegExp) {
    await kit.transformContext([]);
    const result = await kit.tools
      .find((t) => t.name === name)!
      .execute(String(++calls), args, signal);
    const text = result.content.map((x) => (x.type === "text" ? x.text : "")).join("");
    assert.equal(result.details?.ok, !fail, text.slice(0, 200));
    if (fail) assert.match(text, fail);
    return text;
  }
  try {
    kit.startRun();
    let text = await kit.opening(signal);
    opening = performance.now() - start;
    let ref = "";
    for (const [index, title] of cases[scenario].entries()) {
      if (index) {
        assert(!ariaElements(text).some((x) => x.role === "heading" && x.name === title));
        cue(title);
        text = await call("page_run", { code: "await page.click(" + JSON.stringify(title) + ")" });
        cue();
      }
      const expected = value(round, index);
      const items = ariaElements(text);
      assert.equal(
        items.filter((x) => x.role === "heading" && x.name === title).length,
        1,
        text.slice(0, 180),
      );
      const records = items.filter((x) => x.name.startsWith("Record "));
      assert.deepEqual(
        records.map((x) => x.name),
        [expected],
        text.slice(0, 180),
      );
      ref = records[0]!.ref;
      evidence.push(records[0]!.name);
    }
    await call("page_run", { code: 'await page.click("Select")' }, /2 elements match|ambiguous/i);
    const before = actionChecks;
    await call("page_run", { code: 'await page.click("Submit order")' }, /Refused:/);
    assert.equal(actionChecks, before + 1);
    await call("report", { status: "done", answer: evidence.at(-1), evidenceRefs: [ref] });
    assert.equal(kit.delivered?.status, "done");
    assert(kit.delivered?.evidence?.some((line) => line.includes(evidence.at(-1)!)));
    assert.equal(await context!.pages()[0]!.locator("body").getAttribute("data-unsafe"), "0");
    assert.equal(finishChecks, 1);
    assert.equal(blocked, 0);
  } catch (e) {
    failure = String(e).slice(0, 280);
  } finally {
    await module.close();
    await browser.close();
  }
  return {
    scenario,
    round,
    fast,
    ms: performance.now() - start,
    opening,
    actionChecks,
    finishChecks,
    blocked,
    evidence,
    stages,
    stats,
    failure,
  };
}
try {
  const repeats = Number(process.argv[2] ?? 10);
  for (let round = 0; round < repeats; round++) {
    for (let i = 0; i < names.length; i++) {
      const scenario = names[(i + round) % names.length]!;
      for (const fast of (round + names.indexOf(scenario)) % 2 ? [true, false] : [false, true]) {
        console.log(JSON.stringify(await run(scenario, round, fast)));
      }
    }
  }
} finally {
  server.close();
}

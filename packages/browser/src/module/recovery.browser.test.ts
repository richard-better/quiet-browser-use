import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModuleTests } from "../testing/module-tests";

const suite = browserModuleTests();

test("stale target rejections do not consume the no-progress action budget", async () => {
  const s = await suite.setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["owner"]);
  try {
    const opened = await a.execute("browser_open", {
      url: `${suite.fixture.origin}/`,
      identity: "owner",
    });
    assert.equal(opened.status, "succeeded");
    const tab = opened.tab!;
    const page = s.owner.pages()[0]!;
    await page.setContent(
      '<button aria-label="Cheapest 1000 euros" onclick="this.textContent = \'Selected\'">Cheapest</button>',
    );
    for (let price = 1; price <= 3; price++) {
      const observed = await a.execute("browser_observe", { tab });
      const target = observed.observation!.elements[0]!;
      await page.locator("button").evaluate((node, value) => {
        node.setAttribute("aria-label", `Different option ${value}`);
      }, price);
      const rejected = await a.execute("browser_act", {
        tab,
        action: { type: "click", target: target.ref },
      });
      assert.equal(rejected.status, "failed");
      assert.match(rejected.message!, /Target changed since it was observed/);
      assert.ok(rejected.message!.includes(`observed button ${JSON.stringify(target.name)}`));
      assert.match(rejected.message!, new RegExp(`current button "Different option ${price}"`));
    }
    const observed = await a.execute("browser_observe", { tab });
    const allowed = await a.execute("browser_act", {
      tab,
      action: { type: "click", target: observed.observation!.elements[0]!.ref },
    });
    assert.equal(allowed.status, "succeeded", allowed.message);
  } finally {
    await s.module.dispose(taskId);
    await s.close();
  }
});

test("observed aria controls survive volatile state, count, and date changes", async () => {
  const s = await suite.setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["owner"]);
  try {
    const opened = await a.execute("browser_open", {
      url: `${suite.fixture.origin}/`,
      identity: "owner",
    });
    const tab = opened.tab!;
    const page = s.owner.pages()[0]!;
    await page.setContent(
      '<button aria-label="Return, selected, 2 passengers, Jun 13" onclick="this.textContent = \'clicked\'">Return</button>',
    );
    const observed = await a.execute("browser_observe", { tab });
    const target = observed.observation!.elements.find((element) => element.role === "button")!;
    await page.locator("button").evaluate((node) => {
      node.setAttribute("aria-label", "Return, expanded, 1 passenger, Jun 14");
    });
    const clicked = await a.execute("browser_act", {
      tab,
      action: { type: "click", target: target.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
  } finally {
    await s.module.dispose(taskId);
    await s.close();
  }
});

test("an observed control survives a rerender that replaces its subtree", async () => {
  const s = await suite.setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["owner"]);
  try {
    const opened = await a.execute("browser_open", {
      url: `${suite.fixture.origin}/`,
      identity: "owner",
    });
    const tab = opened.tab!;
    const page = s.owner.pages()[0]!;
    await page.setContent(
      '<button aria-label="Change currency"><span>Old contents</span></button>',
    );
    const observed = await a.execute("browser_observe", { tab });
    const target = observed.observation!.elements.find(
      (element) => element.name === "Change currency",
    )!;
    await page.locator("button").evaluate((node) => {
      node.replaceChildren(document.createElement("span"));
      node.firstElementChild!.textContent = "New contents";
      node.setAttribute("onclick", "document.body.dataset.clicked='true'");
    });
    const clicked = await a.execute("browser_act", {
      tab,
      action: { type: "click", target: target.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await page.locator("body").getAttribute("data-clicked"), "true");
  } finally {
    await s.module.dispose(taskId);
    await s.close();
  }
});

test("accessible names include descendant image alternatives that textContent misses", async () => {
  const s = await suite.setup();
  const taskId = crypto.randomUUID();
  const a = s.module.bind(taskId, ["owner"]);
  try {
    const opened = await a.execute("browser_open", {
      url: `${suite.fixture.origin}/`,
      identity: "owner",
    });
    const tab = opened.tab!;
    const page = s.owner.pages()[0]!;
    await page.setContent(
      '<button aria-labelledby="language market country currency"><span id="language">English (UK)</span><img id="market" alt="HU"><span id="country">Hungary </span><span id="currency">€ EUR</span></button>',
    );
    const observed = await a.execute("browser_observe", { tab });
    const target = observed.observation!.elements.find((element) => element.role === "button")!;
    assert.equal(target.name, "English (UK) HU Hungary € EUR");
    assert.equal(await page.locator("button").textContent(), "English (UK)Hungary € EUR");
    const clicked = await a.execute("browser_act", {
      tab,
      action: { type: "click", target: target.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
  } finally {
    await s.module.dispose(taskId);
    await s.close();
  }
});

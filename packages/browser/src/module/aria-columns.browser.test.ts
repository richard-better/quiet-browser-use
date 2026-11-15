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
  directory = await mkdtemp(join(tmpdir(), "quiet-aria-columns-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function observe(html: string) {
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
  const capability = module.bind(crypto.randomUUID(), ["owner"]);
  const opened = await capability.execute("browser_open", {
    url: fixture.origin,
    identity: "owner",
  });
  assert.equal(opened.status, "succeeded");
  const page = context.pages()[0]!;
  await page.setContent(html);
  const observed = await capability.execute("browser_observe", { tab: opened.tab! });
  assert.equal(observed.status, "succeeded", observed.message);
  return {
    capability,
    page,
    tab: opened.tab!,
    observation: observed.observation!,
    async close() {
      await module.close();
      await context.close();
    },
  };
}

const days = ["09.28 H", "09.29 K", "09.30 Sze", "10.01 Cs", "10.02 P", "10.03 Szo", "10.04 V"];
const pick = `onclick="document.querySelector('output').textContent=this.closest('[data-day]').dataset.day+' '+this.textContent"`;
const header = `<div style="display:flex">${days.map((day) => `<div style="flex:1">${day}</div>`).join("")}</div>`;
/** A week of times as a physio booking site shows them: one column per day, Monday empty. */
function week(times: string[][]) {
  const columns = times
    .map(
      (slots, day) =>
        `<div style="flex:1" data-day="${days[day]}">${slots.map((time) => `<button ${pick}>${time}</button>`).join("")}</div>`,
    )
    .join("");
  return `<div>${header}<div style="display:flex">${columns}</div></div><output></output>`;
}

test("times under a day header keep their day when earlier days have none", async () => {
  const s = await observe(
    week([[], ["12:20", "13:20"], ["10:00", "11:00"], ["09:40"], [], [], []]),
  );
  try {
    const text = s.observation.text;
    assert.match(text, /\[column=2\/7 "09\.29 K"\]:\n\s+- button "12:20"/);
    assert.match(text, /\[column=3\/7 "09\.30 Sze"\]:\n\s+- button "10:00"/);
    // A column holding one element is dropped from the snapshot; its element carries the label.
    assert.match(text, /button "09:40" \[ref=[^\]]+\] \[column=4\/7 "10\.01 Cs"\]/);
    assert.doesNotMatch(text, /09\.28 H.*\[column=/);
    const time = s.observation.elements.find((element) => element.name === "09:40")!;
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: time.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "10.01 Cs 09:40");
  } finally {
    await s.close();
  }
});

test("grid cells placed by column keep the header column they sit under", async () => {
  const placed = [
    [2, "12:20"],
    [3, "10:00"],
    [4, "09:40"],
  ] as const;
  const s = await observe(
    `<div style="display:grid;grid-template-columns:repeat(7,1fr)">${days.map((day) => `<div>${day}</div>`).join("")}${placed
      .map(
        ([column, time]) =>
          `<div style="grid-column:${column};grid-row:2"><button>${time}</button></div>`,
      )
      .join("")}</div>`,
  );
  try {
    const text = s.observation.text;
    assert.match(text, /button "12:20" \[ref=[^\]]+\] \[column=2\/7 "09\.29 K"\]/);
    assert.match(text, /button "10:00" \[ref=[^\]]+\] \[column=3\/7 "09\.30 Sze"\]/);
    assert.match(text, /button "09:40" \[ref=[^\]]+\] \[column=4\/7 "10\.01 Cs"\]/);
  } finally {
    await s.close();
  }
});

test("equal columns without a text header number the empty ones they follow", async () => {
  const s = await observe(
    `<div style="display:flex">${["", "A", "", "B", "", "", ""].map((label) => `<div style="flex:1">${label && `<button>${label}</button>`}</div>`).join("")}</div>`,
  );
  try {
    assert.match(s.observation.text, /button "A" \[ref=[^\]]+\] \[column=2\/7\]/);
    assert.match(s.observation.text, /button "B" \[ref=[^\]]+\] \[column=4\/7\]/);
  } finally {
    await s.close();
  }
});

test("rows that read correctly in order and lines of text get no column labels", async () => {
  const s = await observe(
    `${week([["08:00"], ["09:00"], ["10:00"], [], [], [], []])}
    <nav style="display:flex"><a href="#a" style="width:80px">Home</a><div style="flex:1"></div><a href="#b">Account</a></nav>
    <p><span>First</span> <a href="#c">link</a> <span>last</span></p>
    <table><tr><th>Mon</th><th>Tue</th><th>Wed</th></tr><tr><td></td><td><button>Tuesday</button></td><td></td></tr></table>`,
  );
  try {
    assert.doesNotMatch(s.observation.text, /\[column=/);
  } finally {
    await s.close();
  }
});

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "patchright";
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
  directory = await mkdtemp(join(tmpdir(), "quiet-consent-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const SITE = "https://flights.example/search";

/** Google's consent page as it stands in the EU, in German: its buttons' words do not count. */
const consentPage = `<!doctype html><title>Bevor Sie zu Google weitergehen</title>
<form action="https://consent.google.com/save" method="post"><input type="hidden" name="continue" value="${SITE}"><input type="hidden" name="set_eom" value="true"><button>Alle ablehnen</button></form>
<form action="https://consent.google.com/save" method="post"><input type="hidden" name="continue" value="${SITE}"><input type="hidden" name="set_eom" value="false"><button>Alle akzeptieren</button></form>`;

async function serve(context: BrowserContext, choices: string[]) {
  await context.route("https://consent.google.com/**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      choices.push(new URLSearchParams(request.postData() ?? "").get("set_eom") ?? "");
      return route.fulfill({
        contentType: "text/html",
        body: `<script>location.replace(${JSON.stringify(SITE)})</script>`,
      });
    }
    return route.fulfill({ contentType: "text/html", body: consentPage });
  });
  await context.route(SITE, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>Flights</title><h1>Find flights</h1>`,
    }),
  );
}

test("Google's consent page is declined on the way to the site", async () => {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const choices: string[] = [];
  await serve(context, choices);
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { owner: context }, temporaryContext: async () => context }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 5_000,
    onHandoff: async () => {},
  });
  try {
    const capability = module.bind(crypto.randomUUID(), ["owner"]);
    const opened = await capability.execute("browser_open", {
      url: `https://consent.google.com/m?continue=${encodeURIComponent(SITE)}`,
      identity: "owner",
    });
    assert.equal(opened.status, "succeeded", opened.message);
    assert.deepEqual(choices, ["true"]);
    assert.equal(opened.observation?.url, SITE);
    assert.match(opened.observation!.text, /heading "Find flights"/u);
    assert.match(opened.message ?? "", /Declined Google's cookie consent page/u);
  } finally {
    await module.close();
    await context.close();
  }
});

test("Google's consent page that draws plain buttons is declined by its Reject all button", async () => {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const clicked: string[] = [];
  await context.exposeBinding("chose", (_source, choice: string) => clicked.push(choice));
  await context.route("https://consent.google.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>Before you continue to Google</title>
        <button onclick="chose('accept'); location.replace('${SITE}')">Accept all</button>
        <button onclick="chose('reject'); location.replace('${SITE}')">Reject all</button>`,
    }),
  );
  await context.route(SITE, (route) =>
    route.fulfill({ contentType: "text/html", body: `<!doctype html><h1>Find flights</h1>` }),
  );
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { owner: context }, temporaryContext: async () => context }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 5_000,
    onHandoff: async () => {},
  });
  try {
    const opened = await module.bind(crypto.randomUUID(), ["owner"]).execute("browser_open", {
      url: `https://consent.google.com/c/o?continue=${encodeURIComponent(SITE)}`,
      identity: "owner",
    });
    assert.equal(opened.status, "succeeded", opened.message);
    assert.deepEqual(clicked, ["reject"]);
    assert.equal(opened.observation?.url, SITE);
  } finally {
    await module.close();
    await context.close();
  }
});

test("another page with a consent form is left to the agent", async () => {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const choices: string[] = [];
  await context.route(SITE, (route) =>
    route.fulfill({ contentType: "text/html", body: consentPage }),
  );
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { owner: context }, temporaryContext: async () => context }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 5_000,
    onHandoff: async () => {},
  });
  try {
    const capability = module.bind(crypto.randomUUID(), ["owner"]);
    const opened = await capability.execute("browser_open", { url: SITE, identity: "owner" });
    assert.equal(opened.status, "succeeded", opened.message);
    assert.deepEqual(choices, []);
    assert.match(opened.observation!.text, /Alle ablehnen/u);
  } finally {
    await module.close();
    await context.close();
  }
});

test("a Google site opens with its consent declined, unless the browser holds a choice", async () => {
  for (const held of [undefined, "CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg"]) {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    if (held)
      await context.addCookies([
        { name: "SOCS", value: held, domain: ".google.com", path: "/", secure: true },
      ]);
    const cookies: string[] = [];
    await context.route("https://www.google.com/**", (route) => {
      cookies.push(route.request().headers().cookie ?? "");
      return route.fulfill({ contentType: "text/html", body: "<h1>Flights</h1>" });
    });
    const module = new BrowserModule({
      sessions: testSessions({
        contexts: { owner: context },
        temporaryContext: async () => context,
      }),
      credentials: fixture.credentials,
      artifactDirectory: directory,
      timeoutMs: 5_000,
      onHandoff: async () => {},
    });
    try {
      const opened = await module.bind(crypto.randomUUID(), ["owner"]).execute("browser_open", {
        url: "https://www.google.com/travel/flights?hl=en",
        identity: "owner",
      });
      assert.equal(opened.status, "succeeded", opened.message);
      assert.match(cookies[0] ?? "", new RegExp(`SOCS=${held ?? "CAI"}(;|$)`, "u"));
    } finally {
      await module.close();
      await context.close();
    }
  }
});

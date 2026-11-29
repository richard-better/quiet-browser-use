/**
 * The observer looks at a browser however its arm launched it: over a pipe as Patchright does
 * (Quiet), or with its own DevTools port and profile as browser-use and browser-use-pi do.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { signalProcessGroup } from "../process-group";
import { writeChromiumWrapper } from "../chromium";
import { agentPage, BrowserObserver, notAgentPage } from "./observer";

const TITLES: Record<string, string> = { "/second": "Second page", "/results": "Results page" };

let directory: string;
let server: ReturnType<typeof Bun.serve>;
let wrapper: { path: string; launchLog?: string };

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "observer-test-"));
  wrapper = await writeChromiumWrapper(directory, chromium.executablePath(), {
    launchLog: join(directory, "chromium-launches.tsv"),
  });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new Response(
        `<!doctype html><title>${TITLES[new URL(request.url).pathname] ?? "Observer fixture"}</title><h1>Opening hours: 9 to 5</h1>`,
        { headers: { "content-type": "text/html" } },
      ),
  });
});

afterAll(async () => {
  await server.stop(true);
  await rm(directory, { recursive: true, force: true });
});

const isJpeg = (bytes: Buffer) => bytes[0] === 0xff && bytes[1] === 0xd8;

// timeout-justified: each test starts Chromium, which took over 5 s at a load average of 53.
test("a browser Patchright drives over a pipe is seen, newest tab first", async () => {
  const trace = join(directory, "pipe");
  const observer = new BrowserObserver(wrapper.launchLog!, trace);
  await observer.start();
  expect((await observer.look(1)).error).toBe("No browser is running yet.");
  const browser = await chromium.launch({ executablePath: wrapper.path, headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/`);
    const look = await observer.look(2);
    expect(look).toMatchObject({
      request: 2,
      url: `http://127.0.0.1:${server.port}/`,
      title: "Observer fixture",
      text: "Opening hours: 9 to 5",
    });
    expect(isJpeg(await readFile(join(trace, look.screenshot!)))).toBe(true);
    const second = await context.newPage();
    await second.goto(`http://127.0.0.1:${server.port}/second`);
    expect((await observer.look(3)).title).toBe("Second page");
    // The page's scripts saw no extra world or global from the look.
    expect(
      await page.evaluate(() => Object.keys(window).filter((key) => /quiet/i.test(key))),
    ).toEqual([]);
  } finally {
    await browser.close();
  }
  const looks = await observer.stop();
  expect(looks.map((look) => look.request)).toEqual([1, 2, 3]);
  expect(JSON.parse(await readFile(join(trace, "looks.json"), "utf8"))).toHaveLength(3);
}, 60_000);

// timeout-justified: each test starts Chromium, which took over 5 s at a load average of 53.
test("a browser started with its own port and profile is seen", async () => {
  const trace = join(directory, "port");
  const profile = join(directory, "profile");
  const observer = new BrowserObserver(wrapper.launchLog!, trace);
  await observer.start();
  const child = spawn(
    wrapper.path,
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--headless=new",
      "--no-first-run",
      `http://127.0.0.1:${server.port}/`,
    ],
    { detached: true, stdio: "ignore" },
  );
  try {
    let look = await observer.look(1);
    for (let attempt = 0; attempt < 50 && look.title !== "Observer fixture"; attempt++) {
      await Bun.sleep(200);
      look = await observer.look(attempt + 2);
    }
    expect(look).toMatchObject({ title: "Observer fixture", text: "Opening hours: 9 to 5" });
    expect(isJpeg(await readFile(join(trace, look.screenshot!)))).toBe(true);
  } finally {
    await observer.stop();
    if (child.pid) signalProcessGroup(child.pid, "SIGKILL");
  }
}, 60_000);

test("only web pages can be the agent's, and the one it last opened or navigated is", () => {
  for (const url of [
    "about:blank",
    "chrome://omnibox-popup.top-chrome/",
    "chrome-extension://abc/background.html",
    "devtools://devtools/bundled/inspector.html",
    "data:text/html,<title>x</title>",
    "https://encoder.invalid/",
    "http://helper.invalid:8080/x",
  ])
    expect(notAgentPage(url)).toBeString();
  expect(notAgentPage("https://www.example.com/a")).toBeUndefined();
  expect(notAgentPage("http://127.0.0.1:3000/")).toBeUndefined();
  const pages = [
    { url: "https://shop.example/", activity: 3 },
    { url: "https://shop.example/popup", activity: 2 },
    { url: "https://encoder.invalid/", activity: 4 },
    { url: "about:blank", activity: 5 },
  ];
  expect(agentPage(pages)?.url).toBe("https://shop.example/");
  expect(agentPage([{ url: "about:blank", activity: 1 }])).toBeUndefined();
});

// timeout-justified: each test starts Chromium, which took over 5 s at a load average of 53.
test("the look follows the agent's page past a helper page, a tab it left and a blank tab", async () => {
  const trace = join(directory, "helper");
  const observer = new BrowserObserver(wrapper.launchLog!, trace);
  await observer.start();
  const browser = await chromium.launch({ executablePath: wrapper.path, headless: true });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    expect((await observer.look(1)).title).toBe("Observer fixture");
    // Quiet's evidence recorder, as it opens its encoder: a page in a context of its own, at
    // https://encoder.invalid/, opened after the agent's tab and left open.
    const helper = await (await browser.newContext()).newPage();
    await helper.route("https://encoder.invalid/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Quiet</title>" }),
    );
    await helper.goto("https://encoder.invalid/");
    const past = await observer.look(2);
    expect(past).toMatchObject({ url: `${origin}/`, title: "Observer fixture" });
    expect(past.others).toContain("https://encoder.invalid/");
    // A tab the agent opens is its page until it goes back to work in the first one.
    const second = await context.newPage();
    await second.goto(`${origin}/second`);
    expect((await observer.look(3)).title).toBe("Second page");
    await page.goto(`${origin}/results`);
    const back = await observer.look(4);
    expect(back).toMatchObject({ url: `${origin}/results`, title: "Results page" });
    expect(back.others).toEqual(
      expect.arrayContaining(["https://encoder.invalid/", `${origin}/second`]),
    );
    await context.newPage();
    expect((await observer.look(5)).title).toBe("Results page");
  } finally {
    await browser.close();
    await observer.stop();
  }
}, 60_000);

// timeout-justified: each test starts Chromium, which took over 5 s at a load average of 53.
test("a browser with no web page open gives a look without a screenshot", async () => {
  const trace = join(directory, "blank");
  await mkdir(trace);
  const observer = new BrowserObserver(wrapper.launchLog!, trace);
  await observer.start();
  const browser = await chromium.launch({ executablePath: wrapper.path, headless: true });
  try {
    await (await browser.newContext()).newPage();
    const look = await observer.look(1);
    expect(look).toMatchObject({ error: "The browser has no web page open.", url: "" });
    expect(look.screenshot).toBeUndefined();
  } finally {
    await browser.close();
    await observer.stop();
  }
}, 60_000);

test("a tool's selected page wins over a popup's later redirects", () => {
  const pages = [
    { targetId: "work", url: "https://example.com/results", activity: 2 },
    { targetId: "popup", url: "https://example.com/subscribe", activity: 3 },
  ];
  expect(agentPage(pages)?.targetId).toBe("popup");
  expect(agentPage(pages, { url: pages[0]!.url })?.targetId).toBe("work");
  expect(agentPage(pages, { url: "https://example.com/old-url", targetId: "work" })?.targetId).toBe(
    "work",
  );
  // A closed selected tab falls back to the current live targets.
  expect(
    agentPage(pages, { url: "https://example.com/closed", targetId: "closed" })?.targetId,
  ).toBe("popup");
});

// timeout-justified: a real Chromium and a separate observer CDP session.
test("a selected working tab stays captured after an abandoned popup redirects", async () => {
  const observer = new BrowserObserver(wrapper.launchLog!, join(directory, "late-popup"));
  await observer.start();
  const browser = await chromium.launch({ executablePath: wrapper.path, headless: true });
  try {
    const context = await browser.newContext();
    const work = await context.newPage();
    await work.goto(`http://127.0.0.1:${server.port}/results`);
    observer.selectPage({ url: work.url() });
    const popup = await context.newPage();
    await popup.goto(`http://127.0.0.1:${server.port}/second`);
    const look = await observer.look(1);
    expect(look).toMatchObject({
      title: "Results page",
      selection: "tool",
      url: work.url(),
      screenshot: expect.any(String),
    });
    expect(look.others).toContain(popup.url());
  } finally {
    await observer.stop();
    await browser.close();
  }
}, 60_000);

/**
 * The observer looks at a browser however its arm launched it: over a pipe as Patchright does
 * (Quiet), or with its own DevTools port and profile as browser-use and browser-use-pi do.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { signalProcessGroup } from "@quietlabs/development-support/process-group";
import { writeChromiumWrapper } from "../chromium";
import { BrowserObserver } from "./observer";

let directory: string;
let server: ReturnType<typeof Bun.serve>;
let wrapper: { path: string; launchLog?: string };

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "observer-test-"));
  wrapper = await writeChromiumWrapper(directory, chromium.executablePath(), { observe: true });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new Response(
        `<!doctype html><title>${new URL(request.url).pathname === "/second" ? "Second page" : "Observer fixture"}</title><h1>Opening hours: 9 to 5</h1>`,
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

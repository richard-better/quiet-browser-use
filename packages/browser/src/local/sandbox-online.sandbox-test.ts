import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { PageShields } from "../module/page-shields";
import { SandboxBrowsers } from "./sandbox-chromium";

/**
 * Runs the real web sandbox image as Quiet does, with no network, since Chromium on a host with a
 * network interface is never offline. Needs Apple container and QUIET_WEB_SANDBOX_IMAGE:
 * `bun run test:sandbox` in this package.
 */
const image = process.env.QUIET_WEB_SANDBOX_IMAGE;
if (!image) throw new Error("Set QUIET_WEB_SANDBOX_IMAGE to the web sandbox image to test.");
const name = `quiet-online-test-${process.pid}`;
let directory: string;
let browsers: SandboxBrowsers;
let browser: Browser;

async function container(...args: string[]) {
  const run = Bun.spawn(["container", ...args], { stdout: "ignore", stderr: "inherit" });
  return await run.exited;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "quiet-online-"));
  const socket = join(directory, "agent.sock");
  const started = await container(
    "run",
    "--detach",
    "--name",
    name,
    "--network",
    "none",
    "--tmpfs",
    "/tmp",
    "--publish-socket",
    `${socket}:/run/quiet/agent.sock`,
    image,
    "--listen",
    "/run/quiet/agent.sock",
    "--egress-listen",
    "127.0.0.1:3128",
    "--confinement",
    "none",
  );
  expect(started).toBe(0);
  browsers = new SandboxBrowsers(socket);
  // The forwarder's socket appears before the agent listens behind it.
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      browser = await chromium.connectOverCDP(await browsers.temporary());
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(500);
    }
  }
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await browsers?.stop();
  await container("stop", name);
  await container("rm", name);
  await rm(directory, { recursive: true, force: true });
}, 120_000);

test("a page in the sandbox sees itself as online once shielded, though it has no network", async () => {
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const onLine = (page: Awaited<ReturnType<typeof context.newPage>>) =>
    page.evaluate(() => navigator.onLine);

  const open = await context.newPage();
  // Without this the test would pass on a sandbox that had stopped reproducing the bug.
  expect(await onLine(open)).toBe(false);

  const shields = new PageShields({});
  await shields.protect(context);
  await shields.ready(open);
  expect(await onLine(open)).toBe(true);

  const opened = await context.newPage();
  await shields.ready(opened);
  expect(await onLine(opened)).toBe(true);
}, 120_000);

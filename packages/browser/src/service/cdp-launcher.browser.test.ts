import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { chromium } from "patchright";
import { z } from "zod";
import { cdpBrowserLauncher, createManagedBrowser } from "./managed";
import { createBrowserFixture } from "../testing/fixture";

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return z.object({ port: z.number() }).parse(address).port;
}

/**
 * A Chromium on a fixed DevTools port that the test can kill and start again, like a sandbox's.
 * It runs in `timeZone`, as a host starts a profile's Chromium in the owner's zone.
 */
function remoteChromium(directory: string, port: number, timeZone?: string) {
  let process: ChildProcess | undefined;
  async function endpoint() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const version = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => undefined);
      if (version?.ok)
        return z.object({ webSocketDebuggerUrl: z.string() }).parse(await version.json())
          .webSocketDebuggerUrl;
      await sleep(100);
    }
    throw new Error("Chromium did not start.");
  }
  return {
    async start() {
      if (process?.exitCode === null && process.signalCode === null) return await endpoint();
      const env = { ...globalThis.process.env };
      if (timeZone) env.TZ = timeZone;
      process = spawn(
        chromiumExecutable(),
        [
          "--headless=new",
          "--no-sandbox",
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${directory}`,
          "--no-first-run",
          // Keeps Chromium on macOS from asking for the login keychain, which blocks other Keychain use.
          "--use-mock-keychain",
        ],
        { stdio: "ignore", env },
      );
      return await endpoint();
    },
    async kill() {
      const exited = new Promise((resolve) => process?.once("exit", resolve));
      process?.kill("SIGKILL");
      await exited;
    },
  };
}

function chromiumExecutable() {
  return process.env.QUIET_TEST_CHROME ?? chromium.executablePath();
}

test(
  "the browser service reaches a Chromium that was lost and started again",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "quiet-cdp-loss-"));
    const fixture = await createBrowserFixture();
    const port = await freePort();
    const remote = remoteChromium(join(directory, "profile"), port);
    const host = await createManagedBrowser({
      stateDirectory: join(directory, "state"),
      launcher: cdpBrowserLauncher({ endpoint: remote.start }),
      credentials: fixture.credentials,
      onHandoff: async () => {},
    });
    try {
      const first = host.module.bind("first", ["temporary"]);
      assert.equal(
        (await first.execute("browser_open", { identity: "temporary", url: fixture.origin }))
          .status,
        "succeeded",
      );

      await remote.kill();
      await sleep(500);

      // The same task and a new one both reach the restarted browser instead of the dead connection.
      const again = await first.execute("browser_open", {
        identity: "temporary",
        url: fixture.origin,
      });
      assert.equal(again.status, "succeeded", again.message);
      const second = host.module.bind("second", ["temporary"]);
      const reopened = await second.execute("browser_open", {
        identity: "temporary",
        url: fixture.origin,
      });
      assert.equal(reopened.status, "succeeded", reopened.message);
    } finally {
      await host.close().catch(() => {});
      await remote.kill();
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "pages over CDP run in the run's time zone, in new contexts and in a profile's own Chromium",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "quiet-cdp-zone-"));
    const clock = createHttpServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        '<!doctype html><title>Clock</title><p id="zone"></p><script>document.getElementById("zone").textContent = "Page zone: " + Intl.DateTimeFormat().resolvedOptions().timeZone;</script>',
      );
    });
    await new Promise<void>((resolve) => clock.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${z.object({ port: z.number() }).parse(clock.address()).port}/`;
    const fixture = await createBrowserFixture();
    // The shared browser runs in UTC, as the sandbox's does; a profile's Chromium is started in the
    // zone its lease asks for.
    const shared = remoteChromium(join(directory, "shared"), await freePort(), "UTC");
    const profiles: ReturnType<typeof remoteChromium>[] = [];
    const asked: (string | undefined)[] = [];
    const host = await createManagedBrowser({
      stateDirectory: join(directory, "state"),
      launcher: cdpBrowserLauncher({
        endpoint: shared.start,
        async endpointFor(profile, { timeZone }) {
          asked.push(timeZone);
          const chromium = remoteChromium(join(directory, profile), await freePort(), timeZone);
          profiles.push(chromium);
          return await chromium.start();
        },
        release: async () => await profiles.pop()?.kill(),
      }),
      credentials: fixture.credentials,
      onHandoff: async () => {},
    });
    const zoneOf = async (task: ReturnType<typeof host.module.bind>, identity: string) => {
      const opened = await task.execute("browser_open", { identity, url, newTab: true });
      assert.equal(opened.status, "succeeded", opened.message);
      return /Page zone: ([\w/+-]+)/u.exec(opened.observation?.text ?? "")?.[1];
    };
    try {
      const owners = host.module.bind("owners", ["temporary", "agent"], {
        timeZone: "Europe/Budapest",
      });
      assert.equal(await zoneOf(owners, "temporary"), "Europe/Budapest");
      assert.equal(await zoneOf(owners, "agent"), "Europe/Budapest");
      const unknown = host.module.bind("unknown", ["temporary"]);
      assert.equal(await zoneOf(unknown, "temporary"), "UTC");
      assert.deepEqual(asked, ["Europe/Budapest"]);
    } finally {
      await host.close().catch(() => {});
      await shared.kill();
      for (const chromium of profiles) await chromium.kill();
      await new Promise((resolve) => clock.close(resolve));
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("a lazy launcher leaves the browser alone until its first context", async () => {
  let dialed = 0;
  const opened = await cdpBrowserLauncher({
    endpoint: async () => {
      dialed += 1;
      throw new Error("no browser here");
    },
    lazy: true,
  }).open();
  assert.equal(dialed, 0);
  await assert.rejects(() => opened.temporaryContext({}), /no browser here/u);
  assert.equal(dialed, 1);
  await opened.close();
});

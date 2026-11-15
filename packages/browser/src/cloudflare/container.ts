import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "patchright";
import { PersonalDataClient } from "@quietlabs/personal-data-client";
import { authorizedRequest, cdpBrowserLauncher, loadAdBlocker, startBrowser } from "../service";
import {
  browserContainerEnvironmentSchema,
  browserContainerPort,
  browserProfileMaxBytes,
  browserProfileSchema,
  browserVaultOrigin,
} from "./contract";

const HOME = "/home/quiet-browser";
const STATE = `${HOME}/state`;
const CHROMIUM = "/usr/local/bin/chromium";
const DISPLAY = ":99";
/** Caches and locks Chromium rebuilds; a checkpoint keeps cookies, storage and preferences. */
const UNCHECKPOINTED = [
  "Singleton*",
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "component_crx_cache",
  "Crashpad",
  "Service Worker/CacheStorage",
  "Service Worker/ScriptCache",
];

/** Chromium's environment; `TZ` is the zone its pages run in, when one is given. */
type ChromiumEnvironment = { HOME: string; DISPLAY: string; PATH: string; TZ?: string };

/** A profile's Chromium, and the time zone its process runs in (undefined: the Container's). */
type Running = { child: Bun.Subprocess; endpoint: string; timeZone?: string };

/**
 * One headed Chromium per profile on the Container's virtual display, reached over DevTools on
 * loopback. An account profile's Chromium runs only while a task leases it, so a profile that is
 * not running has flushed its cookies and storage and can be checkpointed as it is on disk.
 */
class Chromiums {
  private readonly running = new Map<string, Promise<Running>>();
  /** A profile being exported or restored; it does not start until that finishes. */
  private readonly exclusive = new Map<string, Promise<void>>();
  /** How many times each account profile's Chromium has exited in this boot. */
  private readonly revisions = new Map<string, number>();
  private port = 9223;
  private display?: Promise<Bun.Subprocess>;

  /** Headed on a virtual display: sites such as Booking.com turn headless Chromium away. */
  private startDisplay() {
    return (this.display ??= (async () => {
      const server = Bun.spawn(
        ["Xvfb", DISPLAY, "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
        { stdout: "ignore", stderr: "ignore" },
      );
      // Xvfb is ready once it listens on its socket.
      for (let attempt = 0; !existsSync(`/tmp/.X11-unix/X${DISPLAY.slice(1)}`); attempt++) {
        if (server.exitCode !== null || attempt > 100)
          throw new Error("Virtual display did not start.");
        await Bun.sleep(50);
      }
      return server;
    })());
  }

  private directory(profile: string) {
    return profile === "temporary"
      ? join(STATE, "temporary")
      : join(STATE, "profiles", browserProfileSchema.parse(profile));
  }

  /**
   * The DevTools endpoint of `profile`'s Chromium running in `timeZone`. Its pages see that zone
   * from the process's own, since the default context Quiet uses cannot be given one. A Chromium
   * running in another zone is stopped first; no lease holds it, as each lease asks again.
   */
  async endpoint(profile: string, timeZone?: string): Promise<string> {
    const current = this.running.get(profile);
    const browser = await current?.catch(() => undefined);
    if (browser && browser.timeZone !== timeZone) {
      await this.stop(profile);
      if (this.running.get(profile) === current) this.running.delete(profile);
    }
    let running = this.running.get(profile);
    if (!running) {
      const started = (async () => {
        await this.exclusive.get(profile);
        return this.launch(profile, timeZone);
      })();
      running = started;
      this.running.set(profile, started);
      started.catch(() => {
        if (this.running.get(profile) === started) this.running.delete(profile);
      });
    }
    return running.then((browser) => browser.endpoint);
  }

  private async launch(profile: string, timeZone?: string): Promise<Running> {
    const directory = this.directory(profile);
    if (profile === "temporary") await rm(directory, { recursive: true, force: true });
    await mkdir(join(directory, "Default"), { recursive: true, mode: 0o700 });
    // Quiet fills passwords from the Vault; the profile itself never offers to save them.
    const preferences = Bun.file(join(directory, "Default", "Preferences"));
    if (!(await preferences.exists()))
      await Bun.write(
        preferences,
        JSON.stringify({
          credentials_enable_service: false,
          credentials_enable_autosignin: false,
          profile: { password_manager_enabled: false },
        }),
      );
    await this.startDisplay();
    // Chromium gets no part of the service's environment, such as its boot token.
    const env: ChromiumEnvironment = { HOME, DISPLAY, PATH: "/usr/local/bin:/usr/bin:/bin" };
    if (timeZone) env.TZ = timeZone;
    const port = this.port++;
    const child = Bun.spawn(
      [
        CHROMIUM,
        "--window-size=1440,900",
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${directory}`,
        "--no-first-run",
        "--no-default-browser-check",
        // The Container is the isolation boundary, as it is for Playwright's own launches.
        "--no-sandbox",
        "--password-store=basic",
        "--disable-features=PasswordManagerOnboarding,PasswordLeakDetection",
        "--disable-dev-shm-usage",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-sync",
        "--metrics-recording-only",
        "--no-pings",
        "about:blank",
      ],
      {
        env,
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    const endpoint = `http://127.0.0.1:${port}`;
    void child.exited.then(() => {
      if (profile !== "temporary")
        this.revisions.set(profile, (this.revisions.get(profile) ?? 0) + 1);
      const current = this.running.get(profile);
      void current?.then((browser) => {
        if (browser.child === child && this.running.get(profile) === current)
          this.running.delete(profile);
      });
    });
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null) throw new Error("Chromium exited while starting.");
      const ready = await fetch(`${endpoint}/json/version`).then(
        (response) => response.ok,
        () => false,
      );
      if (ready) return { child, endpoint, timeZone };
      if (attempt > 300) {
        child.kill("SIGKILL");
        throw new Error("Chromium did not start.");
      }
      await Bun.sleep(100);
    }
  }

  /** Closes the profile's Chromium through DevTools so it flushes cookies before exiting. */
  async stop(profile: string) {
    const browser = await this.running.get(profile)?.catch(() => undefined);
    if (!browser) return;
    try {
      const connection = await chromium.connectOverCDP(browser.endpoint, { timeout: 5_000 });
      await (await connection.newBrowserCDPSession()).send("Browser.close").catch(() => {});
    } catch {
      browser.child.kill("SIGTERM");
    }
    await Promise.race([browser.child.exited, Bun.sleep(10_000)]);
    if (browser.child.exitCode === null) {
      browser.child.kill("SIGKILL");
      await browser.child.exited;
    }
  }

  async stopAll() {
    await Promise.all([...this.running.keys()].map((profile) => this.stop(profile)));
    (await this.display?.catch(() => undefined))?.kill();
    this.display = undefined;
  }

  async list() {
    const names = await readdir(join(STATE, "profiles")).catch(() => []);
    return names
      .filter((name) => browserProfileSchema.safeParse(name).success)
      .sort()
      .map((name) => ({ name, revision: this.revisions.get(name) ?? 0 }));
  }

  private async hold<T>(profile: string, operation: () => Promise<T>): Promise<T | "busy"> {
    if (this.running.has(profile) || this.exclusive.has(profile)) return "busy";
    const held = operation();
    const released = held.then(
      () => {},
      () => {},
    );
    this.exclusive.set(profile, released);
    try {
      return await held;
    } finally {
      this.exclusive.delete(profile);
    }
  }

  /** A gzip tar of a profile that is not running, with the revision it was taken at. */
  export(profile: string) {
    const name = browserProfileSchema.parse(profile);
    return this.hold(name, async () => {
      const directory = this.directory(name);
      if (!(await stat(directory).catch(() => undefined))?.isDirectory()) return undefined;
      const revision = this.revisions.get(name) ?? 0;
      const archive = Bun.spawn(
        [
          "tar",
          "-czf",
          "-",
          ...UNCHECKPOINTED.map((pattern) => `--exclude=${pattern}`),
          "-C",
          directory,
          ".",
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      const bytes = new Uint8Array(await new Response(archive.stdout).arrayBuffer());
      if ((await archive.exited) !== 0) throw new Error("Profile archive failed.");
      if (bytes.byteLength > browserProfileMaxBytes) throw new Error("Profile is too large.");
      return { bytes, revision };
    });
  }

  /** Replaces a profile that is not running with a checkpoint the Durable Object kept. */
  restore(profile: string, bytes: Uint8Array) {
    const name = browserProfileSchema.parse(profile);
    return this.hold(name, async () => {
      if (bytes.byteLength > browserProfileMaxBytes) throw new Error("Profile is too large.");
      await mkdir(join(STATE, "restoring"), { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(STATE, "restoring", `${name}-`));
      try {
        const archive = Bun.spawn(["tar", "-xzf", "-", "--no-same-owner", "-C", staging], {
          stdin: bytes,
          stdout: "ignore",
          stderr: "ignore",
        });
        if ((await archive.exited) !== 0) throw new Error("Profile checkpoint is invalid.");
        await mkdir(join(STATE, "profiles"), { recursive: true, mode: 0o700 });
        await rm(this.directory(name), { recursive: true, force: true });
        await rename(staging, this.directory(name));
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    });
  }

  remove(profile: string) {
    const name = browserProfileSchema.parse(profile);
    return this.hold(name, () => rm(this.directory(name), { recursive: true, force: true }));
  }
}

/**
 * The browser service in its Cloudflare Container. Only the owner's private Browser Durable
 * Object reaches it, and only with this boot's token; logins come from the private personal-data
 * Worker through that Durable Object's interception, which adds the runtime capability the
 * Container never holds.
 */
export async function runCloudflareBrowser(source = process.env) {
  const own = browserContainerEnvironmentSchema.parse({
    QUIET_BROWSER_TOKEN: source.QUIET_BROWSER_TOKEN,
    QUIET_BROWSER_BOOT: source.QUIET_BROWSER_BOOT,
    QUIET_BROWSER_CREDENTIALS: source.QUIET_BROWSER_CREDENTIALS,
  });
  await mkdir(join(STATE, "profiles"), { recursive: true, mode: 0o700 });
  const chromiums = new Chromiums();
  const service = await startBrowser({
    // An account profile's Chromium stops when its lease ends, so its profile can be checkpointed.
    launcher: cdpBrowserLauncher({
      endpoint: () => chromiums.endpoint("temporary"),
      endpointFor: (profile, { timeZone }) => chromiums.endpoint(profile, timeZone),
      release: (profile) => chromiums.stop(profile),
      stop: () => chromiums.stopAll(),
    }),
    logins:
      own.QUIET_BROWSER_CREDENTIALS === "vault"
        ? new PersonalDataClient({ origin: browserVaultOrigin, token: own.QUIET_BROWSER_TOKEN })
        : undefined,
    stateDirectory: join(STATE, "service"),
    adBlocker: await loadAdBlocker(join(STATE, "service")),
  });
  let quiescing: Promise<void> | undefined;
  const server = Bun.serve({
    port: browserContainerPort,
    hostname: "0.0.0.0",
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") return Response.json({ boot: own.QUIET_BROWSER_BOOT });
      // Browser actions run as long as their own deadlines allow.
      server.timeout(request, 0);
      if (!authorizedRequest(request, own.QUIET_BROWSER_TOKEN))
        return Response.json({ error: "unauthorized" }, { status: 401 });
      if (url.pathname === "/quiet/quiesce" && request.method === "POST") {
        // Ends every run so each account profile's Chromium exits and can be checkpointed.
        await (quiescing ??= service.stop().finally(() => chromiums.stopAll()));
        return Response.json({ quiesced: true });
      }
      if (url.pathname === "/quiet/profiles" && request.method === "GET")
        return Response.json({ profiles: await chromiums.list() });
      const profile = /^\/quiet\/profiles\/([a-f0-9]{64})$/u.exec(url.pathname)?.[1];
      if (profile) {
        if (request.method === "GET") {
          const exported = await chromiums.export(profile);
          if (exported === "busy") return new Response(null, { status: 409 });
          if (!exported) return new Response(null, { status: 404 });
          return new Response(exported.bytes, {
            headers: { "x-quiet-profile-revision": String(exported.revision) },
          });
        }
        if (request.method === "PUT") {
          const restored = await chromiums.restore(
            profile,
            new Uint8Array(await request.arrayBuffer()),
          );
          return new Response(null, { status: restored === "busy" ? 409 : 204 });
        }
        if (request.method === "DELETE") {
          const removed = await chromiums.remove(profile);
          return new Response(null, { status: removed === "busy" ? 409 : 204 });
        }
        return new Response(null, { status: 405 });
      }
      if (quiescing) return Response.json({ error: "Run unavailable." }, { status: 404 });
      return service.fetch(request);
    },
  });
  return {
    async stop() {
      await server.stop(true);
      await service.stop();
      await chromiums.stopAll();
    },
  };
}

import {
  CdpBridge,
  contextWithSignal,
  publishedSandboxAgent,
  type SandboxAgent,
  type SandboxLease,
  type SandboxLeases,
  type SandboxProcess,
} from "@quietlabs/sandbox-client";

/** Chromium's environment in the sandbox; `TZ` is the zone its pages run in, when one is given. */
type ChromiumEnvironment = { HOME: string; PATH: string; TZ?: string };

/** Where the web sandbox keeps browser profiles; its volume persists them. */
const PROFILES = "/home/quiet-browser/profiles";
const DEVTOOLS_PORT = 9222;

/**
 * Chromium in the web sandbox, started through its agent and reached only through a DevTools
 * bridge on this host. It browses through the sandbox's egress proxy and never offers to save
 * passwords, since Quiet fills them from its vault.
 */
class SandboxChromium {
  private readonly cdp: CdpBridge;
  private readonly profile: string;
  private readonly port: number;
  /** The zone Chromium's process runs in; undefined, the sandbox's own. */
  readonly timeZone?: string;
  private readonly stopping = new AbortController();
  /** Chromium's process while it runs; concurrent callers share one start. */
  private running?: Promise<SandboxProcess>;
  /** Keeps the web sandbox running from before Chromium starts until it and its bridge are gone. */
  private pin?: SandboxLease;

  /**
   * `profile` names a directory under the sandbox's profiles; each needs its own `port`. Chromium
   * runs in `timeZone` when it is set.
   */
  constructor(
    agentSocket: string,
    private readonly agent: SandboxAgent,
    options: { profile: string; port: number; timeZone?: string } = {
      profile: "default",
      port: DEVTOOLS_PORT,
    },
  ) {
    if (!/^[\w-]+$/u.test(options.profile)) throw new Error("Invalid browser profile name.");
    this.profile = `${PROFILES}/${options.profile}`;
    this.port = options.port;
    this.timeZone = options.timeZone;
    this.cdp = new CdpBridge(agentSocket, options.port).start();
  }

  /** Starts Chromium unless it runs, and resolves its DevTools endpoint through the bridge. */
  async endpoint(): Promise<string> {
    this.stopping.signal.throwIfAborted();
    for (let attempt = 0; ; attempt++) {
      try {
        // Each attempt starts it again if it exited meanwhile, as a lost Chromium has.
        this.running ??= this.start().catch((error) => {
          this.running = undefined;
          throw error;
        });
        await this.running;
        return await this.cdp.browserEndpoint();
      } catch (error) {
        this.stopping.signal.throwIfAborted();
        if (attempt > 100) throw error;
        await Bun.sleep(100);
      }
    }
  }

  private async start() {
    const pin = await this.agent.lease(this.stopping.signal);
    try {
      // Its preparation and its process must reach one instance, or the profile is not set up.
      const process = await this.agent.within(pin, () => this.startProcess());
      this.pin = pin;
      // A Chromium that exits is started again on the next request, and until then needs no
      // sandbox. One being stopped keeps its pin until `stop` has closed its bridge.
      void process.exited.then(() => {
        this.running = undefined;
        if (!this.stopping.signal.aborted) pin?.release();
      });
      return process;
    } catch (error) {
      pin?.release();
      throw error;
    }
  }

  private async startProcess() {
    const variables: ChromiumEnvironment = {
      HOME: "/home/quiet-browser",
      PATH: "/usr/local/bin:/usr/bin:/bin",
    };
    if (this.timeZone) variables.TZ = this.timeZone;
    const env = this.agent.env({
      id: "web-sandbox",
      cwd: "/home/quiet-browser",
      policy: { read: ["/"], write: ["/home/quiet-browser", "/tmp"] },
      env: variables,
    });
    const context = contextWithSignal(this.stopping.signal);
    // Password saving stays off in the profile itself, not only on the command line.
    const preferences = `${this.profile}/Default/Preferences`;
    const existing = await env.exists(preferences, context);
    if (!existing.ok) throw existing.error;
    if (!existing.value) {
      const created = await env.createDir(`${this.profile}/Default`, { recursive: true }, context);
      if (!created.ok) throw created.error;
      const written = await env.writeFile(
        preferences,
        JSON.stringify({
          credentials_enable_service: false,
          credentials_enable_autosignin: false,
          profile: { password_manager_enabled: false },
        }),
        context,
      );
      if (!written.ok) throw written.error;
    }
    return env.spawn(
      [
        // Headed on a virtual display: sites such as Booking.com and Kayak turn headless
        // Chromium away or serve it a degraded page, which left browser helpers blocked.
        "/usr/bin/xvfb-run",
        "--auto-servernum",
        "--server-args=-screen 0 1440x900x24 -nolisten tcp",
        "/usr/local/bin/chromium",
        "--window-size=1440,900",
        `--remote-debugging-port=${this.port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${this.profile}`,
        "--proxy-server=http://127.0.0.1:3128",
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
        "--disable-features=PasswordManagerOnboarding,PasswordLeakDetection",
        "--disable-dev-shm-usage",
        // No updater, sync, metrics or other calls home: the sandbox's traffic is the agent's.
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-sync",
        "--metrics-recording-only",
        "--no-pings",
      ],
      { signal: this.stopping.signal },
    );
  }

  /**
   * Kills Chromium and resolves once its process has exited, so its profile can start again. The
   * sandbox is released only after that and the DevTools bridge are gone.
   */
  async stop() {
    const running = this.running;
    // Aborting kills Chromium's process group in the sandbox.
    this.stopping.abort();
    await running?.then(
      (process) => process.exited,
      () => {},
    );
    this.cdp.stop();
    this.pin?.release();
  }
}

/** How long an account profile's Chromium outlives its last lease, so a follow-up task reuses it. */
const PROFILE_IDLE_MS = 2 * 60_000;

/**
 * One Chromium per account profile in the web sandbox, so a signed-in account keeps its cookies
 * in its own profile directory between leases, plus a default one for temporary sessions.
 */
export class SandboxBrowsers {
  private readonly browsers = new Map<string, { chromium: SandboxChromium; port: number }>();
  /** Profiles whose Chromium is shutting down; it must exit before the profile starts again. */
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly idle = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly freePorts: number[] = [];
  private nextPort = DEVTOOLS_PORT + 1;
  private readonly agent: SandboxAgent;

  constructor(
    private readonly agentSocket: string,
    private readonly idleMs = PROFILE_IDLE_MS,
    leases?: SandboxLeases,
  ) {
    this.agent = publishedSandboxAgent(agentSocket, { leases });
  }

  /** The browser for temporary sessions; its contexts are discarded with each lease. */
  readonly temporary = () => this.browser("default", DEVTOOLS_PORT).endpoint();

  /**
   * The browser that keeps `profile`, started on first use, running in `timeZone`. Its pages see
   * that zone from the process's own, since the default context Quiet uses cannot be given one. A
   * browser kept idle in another zone is stopped first; no lease holds it, as each lease asks again.
   */
  readonly forProfile = async (profile: string, { timeZone }: { timeZone?: string } = {}) => {
    clearTimeout(this.idle.get(profile));
    this.idle.delete(profile);
    const kept = this.browsers.get(profile)?.chromium;
    if (kept && kept.timeZone !== timeZone) await this.stopProfile(profile);
    await this.stopping.get(profile);
    return await this.browser(profile, undefined, timeZone).endpoint();
  };

  /** Stops `profile`'s Chromium once it has gone unused for a while after its lease ended. */
  readonly release = async (profile: string) => {
    clearTimeout(this.idle.get(profile));
    this.idle.set(
      profile,
      setTimeout(() => {
        this.idle.delete(profile);
        void this.stopProfile(profile);
      }, this.idleMs),
    );
  };

  private browser(profile: string, port?: number, timeZone?: string) {
    let browser = this.browsers.get(profile)?.chromium;
    if (!browser) {
      const assigned = port ?? this.freePorts.pop() ?? this.nextPort++;
      browser = new SandboxChromium(this.agentSocket, this.agent, {
        profile,
        port: assigned,
        timeZone,
      });
      this.browsers.set(profile, { chromium: browser, port: assigned });
    }
    return browser;
  }

  private stopProfile(profile: string) {
    const browser = this.browsers.get(profile);
    if (!browser) return;
    this.browsers.delete(profile);
    const stopped = browser.chromium.stop().finally(() => {
      if (this.stopping.get(profile) === stopped) this.stopping.delete(profile);
      this.freePorts.push(browser.port);
    });
    this.stopping.set(profile, stopped);
    return stopped;
  }

  async stop() {
    for (const timer of this.idle.values()) clearTimeout(timer);
    this.idle.clear();
    await Promise.all([...this.browsers.keys()].map((profile) => this.stopProfile(profile)));
    this.agent.close();
  }
}

import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "patchright";
import { SiteProcedures } from "../module/site-procedures";
import { AccountSessionPool, type AccountLease } from "./account-sessions";
import { BrowserModule, type BrowserContextOptions, type BrowserModuleOptions } from "../module";

/**
 * The Chromium the browser service drives. Temporary sessions take disposable contexts from it, and
 * each account profile takes a lease on a context that outlives the task only while it is leased.
 * A context's pages run in `options.timeZone` when it is set, else in the host's own zone.
 */
export type OpenedBrowser = {
  temporaryContext(options: BrowserContextOptions): Promise<BrowserContext>;
  accountContext(profile: string, options: BrowserContextOptions): Promise<AccountLease>;
  close(): Promise<void>;
};
export type BrowserLauncher = { open(): Promise<OpenedBrowser> };

/**
 * Drives Chromium that already runs elsewhere (the web sandbox) over CDP. Temporary sessions and
 * account sessions both use contexts of the connected browser, so a single endpoint serves every
 * identity. Unlike the tests' `localBrowserLauncher`, an account profile is not a
 * persistent directory the binary owns: its cookies live in a browser context that ends when the
 * lease is released, unless `endpointFor` names a Chromium that keeps a profile of its own.
 *
 * `endpointFor(profile, options)` is the seam for per-identity profiles: the host starts one Chromium
 * per profile directory and returns its CDP endpoint. Each such connection uses that browser's
 * default context, so the profile's cookies persist between leases. That context exists before
 * Quiet connects, so it cannot be given a zone the way a new context is: the host runs that
 * Chromium in `options.timeZone` instead, starting it again when it runs in another zone, which
 * it may since no lease holds it then. `release(profile)` runs once a
 * profile's lease has disconnected, and `stop()` once the whole browser has, so a host can stop the
 * Chromiums it started.
 */
export function cdpBrowserLauncher(options: {
  endpoint: () => Promise<string>;
  endpointFor?: (profile: string, options: BrowserContextOptions) => Promise<string>;
  release?: (profile: string) => Promise<void>;
  stop?: () => Promise<void>;
  connectTimeoutMs?: number;
  /** Leaves the browser alone until its first session, for a host that starts it on demand. */
  lazy?: boolean;
}): BrowserLauncher {
  const timeout = options.connectTimeoutMs ?? 15_000;
  return {
    async open() {
      let closed = false;
      let connection: Promise<Browser> | undefined;
      // A browser that exits or whose host restarts drops this connection for good, so the next
      // use dials the endpoint again, which starts the browser if it is gone.
      const connect = () => {
        const attempt = (async () => {
          const connected = await chromium.connectOverCDP(await options.endpoint(), { timeout });
          connected.once("disconnected", () => {
            if (connection === attempt) connection = undefined;
          });
          return connected;
        })();
        connection = attempt;
        attempt.catch(() => {
          if (connection === attempt) connection = undefined;
        });
        return attempt;
      };
      const connected = () => {
        if (closed) throw new Error("The browser is closed.");
        return connection ?? connect();
      };
      const withBrowser = async <T>(use: (browser: Browser) => Promise<T>) => {
        const browser = await connected();
        try {
          return await use(browser);
        } catch (error) {
          // The connection was lost while in use: try once more on a fresh one.
          if (browser.isConnected() || closed) throw error;
          return await use(await connected());
        }
      };
      if (!options.lazy) await connected();
      const newContext = (setup: BrowserContextOptions) =>
        withBrowser((browser) => browser.newContext(contextOptions(setup)));
      return {
        temporaryContext: newContext,
        async accountContext(profile, setup) {
          if (!options.endpointFor) {
            const opened = await newContext(setup);
            return { context: opened, close: () => opened.close() };
          }
          const endpoint = await options.endpointFor(profile, setup);
          const profileBrowser = await chromium.connectOverCDP(endpoint, { timeout });
          const context = profileBrowser.contexts()[0] ?? (await profileBrowser.newContext());
          return {
            context,
            close: () => disconnect(profileBrowser, () => options.release?.(profile)),
          };
        },
        async close() {
          closed = true;
          const browser = await connection?.catch(() => undefined);
          if (browser) await disconnect(browser, options.stop);
          else await options.stop?.();
        },
      };
    },
  };
}

/**
 * A headless Chromium of Patchright's own, apart from any browser a launcher drives, for work that
 * is not a task's: encoding failure videos.
 */
export function headlessChromium() {
  return chromium.launch({
    channel: "chromium",
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
}

/** Playwright's options for a new context set up with `options`. */
export function contextOptions(options: BrowserContextOptions) {
  return options.timeZone ? { timezoneId: options.timeZone } : {};
}

async function temporaryLease(
  opened: OpenedBrowser,
  options: BrowserContextOptions,
): Promise<AccountLease> {
  const context = await opened.temporaryContext(options);
  return { context, close: () => context.close() };
}

/** Removes every entry in `directory`; a directory that does not exist is already empty. */
async function emptyDirectory(directory: string) {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  await Promise.all(
    entries.map((entry) => rm(join(directory, entry), { recursive: true, force: true })),
  );
}

/** Drops the CDP connection, then runs `after` even when dropping it failed. */
async function disconnect(browser: Browser, after?: () => Promise<void> | undefined) {
  try {
    await browser.close();
  } finally {
    await after?.();
  }
}

export async function createManagedBrowser(options: {
  stateDirectory: string;
  credentials: BrowserModuleOptions["credentials"];
  onHandoff: BrowserModuleOptions["onHandoff"];
  launcher: BrowserLauncher;
  adBlocker?: BrowserModuleOptions["adBlocker"];
  adaptiveSettle?: boolean;
  humanInput?: boolean;
  tracer?: BrowserModuleOptions["tracer"];
  /** The headless browser failure videos are encoded in; Patchright's own Chromium by default. */
  evidenceBrowser?: BrowserModuleOptions["evidenceBrowser"];
  scrubber?: BrowserModuleOptions["scrubber"];
}) {
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
  // Tasks live in memory, so files left by a service that stopped are never cleaned up by a task.
  await emptyDirectory(join(options.stateDirectory, "artifacts"));
  let accountSessions: AccountSessionPool | undefined;
  let browser: OpenedBrowser | undefined;
  try {
    browser = await options.launcher.open();
    const opened = browser;
    accountSessions = new AccountSessionPool((profile, _identity, context) =>
      profile ? opened.accountContext(profile, context) : temporaryLease(opened, context),
    );
    const module = new BrowserModule({
      procedures: new SiteProcedures(join(options.stateDirectory, "procedures")),
      sessions: accountSessions,
      credentials: options.credentials,
      adaptiveSettle: options.adaptiveSettle,
      tracer: options.tracer,
      artifactDirectory: join(options.stateDirectory, "artifacts"),
      onHandoff: options.onHandoff,
      adBlocker: options.adBlocker,
      humanInput: options.humanInput,
      // Started on the first failure that has a video to save, never in the tasks' browser,
      // whose tab list and screen the encoder page would otherwise join.
      evidenceBrowser: options.evidenceBrowser ?? headlessChromium,
      scrubber: options.scrubber,
    });
    return {
      module,
      async close() {
        await module.close();
        await accountSessions?.close();
        await opened.close();
      },
    };
  } catch (error) {
    await accountSessions?.close();
    await browser?.close();
    throw error;
  }
}

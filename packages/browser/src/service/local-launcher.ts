import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "patchright";
import type { BrowserContextOptions } from "../module";
import { contextOptions, type BrowserLauncher } from "./managed";

export type LocalBrowserOptions = {
  executablePath?: string;
  headless?: boolean;
  /**
   * The browser host's own time zone, as a sandbox's system zone is: pages run in it when their
   * run names no owner's zone. Unset, this machine's.
   */
  timezoneId?: string;
  /**
   * Origins an eval serves itself: requests to them never reach the network and are answered by
   * `fetch`, so a fixture site can stand at a real site's address.
   */
  sites?: readonly { origin: string; fetch(request: Request): Promise<Response> }[];
};

/** Answers the eval's own sites in `context`. */
async function serveSites(context: BrowserContext, sites: LocalBrowserOptions["sites"]) {
  for (const site of sites ?? [])
    await context.route(`${site.origin}/**`, async (route) => {
      const request = route.request();
      const body = request.postDataBuffer();
      const response = await site.fetch(
        new Request(request.url(), {
          method: request.method(),
          headers: await request.allHeaders(),
          body: body && request.method() !== "GET" ? new Uint8Array(body) : undefined,
        }),
      );
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    });
}

/**
 * The user agent `browser` sends when it runs headed. A headless Chromium names itself
 * "HeadlessChrome" in it, and bot checks refuse that: Cloudflare walled every headless load of
 * 9GAG's /top/year on 2026-11-22 and let every one through with this user agent.
 */
async function headedUserAgent(browser: Browser) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const agent = await page.evaluate(() => navigator.userAgent);
    // A headed Chromium reports its major version alone, as user agent reduction has it.
    return agent.replace(/HeadlessChrome\/(\d+)[\d.]*/u, "Chrome/$1.0.0.0");
  } finally {
    await context.close();
  }
}

/**
 * Launches Patchright's Chromium (or `executablePath`) on this machine. Temporary sessions take
 * contexts of one browser; account profiles are persistent user-data directories under
 * `stateDirectory/accounts`, one Chromium per profile, each locked against a second launch by
 * `chromium-launcher.py` (which needs `python3`).
 */
export function localBrowserLauncher(
  options: LocalBrowserOptions & { stateDirectory: string },
): BrowserLauncher {
  return {
    async open() {
      const launch = {
        channel: "chromium",
        headless: options.headless ?? false,
        executablePath: fileURLToPath(new URL("./chromium-launcher.py", import.meta.url)),
        // Without it Chromium on macOS asks for the login keychain in a dialog and blocks until
        // someone answers it. Patchright adds it too; it is named here so it never depends on that.
        args: ["--use-mock-keychain"],
        env: {
          ...process.env,
          QUIET_CHROMIUM_EXECUTABLE: options.executablePath ?? chromium.executablePath(),
        },
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      };
      const browser = await chromium.launch(launch);
      const userAgent = launch.headless ? await headedUserAgent(browser) : undefined;
      const zoned = (setup: BrowserContextOptions) => ({
        ...contextOptions({ timeZone: setup.timeZone ?? options.timezoneId }),
        locale: "en-US",
        extraHTTPHeaders: { "Accept-Language": "en-US,en" },
        ...(userAgent ? { userAgent } : {}),
      });
      return {
        async temporaryContext(setup) {
          const context = await browser.newContext(zoned(setup));
          await serveSites(context, options.sites);
          return context;
        },
        async accountContext(profile, setup) {
          const context = await chromium.launchPersistentContext(
            join(options.stateDirectory, "accounts", profile),
            { ...launch, ...zoned(setup) },
          );
          await serveSites(context, options.sites);
          return { context, close: () => context.close() };
        },
        close: () => browser.close(),
      };
    },
  };
}

import { timingSafeEqual } from "node:crypto";
import { browserRunIdentities } from "@quietlabs/browser-contract";
import type { LocalTracing } from "@quietlabs/telemetry/local-tracing";
import type { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import { agentLogins, type BrowserLogins } from "./credentials";
import { createManagedBrowser, type BrowserLauncher } from "./managed";
import { createBrowserRoutes } from "./routes";
import type { Scrubber } from "../scrubber";

export { loadAdBlocker } from "./ad-blocker";
export type { BrowserLogins } from "./credentials";
export { cdpBrowserLauncher, type BrowserLauncher } from "./managed";

/** The browser service mounted in a host's listener. There is no listener here. */
export type BrowserService = {
  /** The HTTP API. The host authenticates the request; this handler trusts it. */
  fetch(request: Request): Promise<Response>;
  stop(): Promise<void>;
};

/**
 * Starts the browser service against a browser the host provides. Both hosts and the tests'
 * listener in `testing/http-host.ts` go through `createBrowserRoutes`, so the API is the same in each.
 */
export async function startBrowser(options: {
  launcher: BrowserLauncher;
  /** Vault logins, filled for the agent identity only. Absent: no logins. */
  logins?: BrowserLogins;
  stateDirectory: string;
  /** Filters every page the service's own contexts load; hosts pass `loadAdBlocker`'s. */
  adBlocker: PlaywrightBlocker;
  /** Human-like pointer and typing; absent, on. See `BrowserModuleOptions.humanInput`. */
  humanInput?: boolean;
  localTracing?: LocalTracing;
  /** Scrubs credentials from the request URLs and headers the browser reports; absent, `defaultScrubber`. */
  scrubber?: Scrubber;
}): Promise<BrowserService> {
  const managed = await createManagedBrowser({
    launcher: options.launcher,
    stateDirectory: options.stateDirectory,
    credentials: agentLogins(options.logins),
    // Handoffs are served from memory by the `handoffs` route; nothing else reads them.
    onHandoff: async () => {},
    adBlocker: options.adBlocker,
    humanInput: options.humanInput,
    localTracing: options.localTracing,
    scrubber: options.scrubber,
  });
  try {
    const routes = createBrowserRoutes({
      module: managed.module,
      identities: () => browserRunIdentities,
      localTracing: options.localTracing,
    });
    return {
      fetch: (request) => routes.handle(request),
      async stop() {
        await managed.close();
      },
    };
  } catch (error) {
    await managed.close();
    throw error;
  }
}

/** Whether `request` presents the host's bearer `token`, compared in constant time. */
export function authorizedRequest(request: Request, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const presented = Buffer.from(request.headers.get("authorization") ?? "");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

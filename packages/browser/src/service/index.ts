import { timingSafeEqual } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserRunIdentities } from "@quietlabs/browser-contract";
import type { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import type { CredentialAccess } from "../module";
import { createManagedBrowser, type BrowserLauncher } from "./managed";
import { localBrowserLauncher } from "./local-launcher";
import { createBrowserRoutes } from "./routes";
import type { Scrubber } from "../scrubber";
import type { Tracer } from "../tracing";

export { loadAdBlocker } from "./ad-blocker";
export { cdpBrowserLauncher, type BrowserLauncher } from "./managed";

/** The browser service mounted in a host's listener. There is no listener here. */
export type BrowserService = {
  /** The HTTP API. The host authenticates the request; this handler trusts it. */
  fetch(request: Request): Promise<Response>;
  stop(): Promise<void>;
};

export type StartBrowserOptions = {
  /** The Chromium the service drives. Absent, a headless `localBrowserLauncher`. */
  launcher?: BrowserLauncher;
  /**
   * Saved logins the service may fill, and only through its trusted sign-in step. Absent, there
   * are none: listing finds no accounts and a fill fails.
   */
  credentials?: CredentialAccess;
  /**
   * Where the service keeps account profiles, site procedures and artifacts. Absent, a private
   * temporary directory removed by `stop`.
   */
  stateDirectory?: string;
  /** Filters every page the service's own contexts load (see `loadAdBlocker`). Absent, none. */
  adBlocker?: PlaywrightBlocker;
  /** Human-like pointer and typing; absent, on. See `BrowserModuleOptions.humanInput`. */
  humanInput?: boolean;
  /** Receives the browser's spans and joins them to a request's `traceparent`. Absent, none. */
  tracer?: Tracer;
  /** Scrubs credentials from the request URLs and headers the browser reports. Absent, `defaultScrubber`. */
  scrubber?: Scrubber;
};

/** No accounts: listing finds none and reading one fails. */
export const noCredentials: CredentialAccess = {
  list: async () => [],
  read: async () => Promise.reject(new Error("This browser service has no accounts.")),
};

/**
 * Starts the browser service. With no options it drives a headless local Chromium with no saved
 * logins, keeps its state in a temporary directory, traces nothing and scrubs with the default
 * scrubber. Tests' listener in `testing/http-host.ts` goes through the same `createBrowserRoutes`,
 * so the API is the same in each.
 */
export async function startBrowser(options: StartBrowserOptions = {}): Promise<BrowserService> {
  const temporary = options.stateDirectory
    ? undefined
    : await mkdtemp(join(tmpdir(), "browser-service-"));
  const stateDirectory = options.stateDirectory ?? temporary!;
  const removeTemporary = async () => {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  };
  let managed: Awaited<ReturnType<typeof createManagedBrowser>>;
  try {
    managed = await createManagedBrowser({
      launcher: options.launcher ?? localBrowserLauncher({ stateDirectory, headless: true }),
      stateDirectory,
      credentials: options.credentials ?? noCredentials,
      // Handoffs are served from memory by the `handoffs` route; nothing else reads them.
      onHandoff: async () => {},
      adBlocker: options.adBlocker,
      humanInput: options.humanInput,
      tracer: options.tracer,
      scrubber: options.scrubber,
    });
  } catch (error) {
    await removeTemporary();
    throw error;
  }
  const stop = async () => {
    try {
      await managed.close();
    } finally {
      await removeTemporary();
    }
  };
  try {
    const routes = createBrowserRoutes({
      module: managed.module,
      identities: () => browserRunIdentities,
      tracer: options.tracer,
    });
    return { fetch: (request) => routes.handle(request), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Whether `request` presents the host's bearer `token`, compared in constant time. */
export function authorizedRequest(request: Request, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const presented = Buffer.from(request.headers.get("authorization") ?? "");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

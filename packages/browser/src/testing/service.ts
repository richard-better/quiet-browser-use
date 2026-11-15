import { randomUUID } from "node:crypto";
import type { BrowserIdentity } from "@quietlabs/browser-contract";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import type { LocalTracing } from "@quietlabs/telemetry/local-tracing";
import type { BrowserModuleOptions, CredentialAccess } from "../module";
import { createManagedBrowser } from "../service/managed";
import { createBrowserHost } from "./http-host";
import { localBrowserLauncher } from "./local-launcher";
import type {
  startTestBrowserService as Signature,
  TestBrowserServiceOptions,
} from "./service-api";

/** No accounts: listing finds none and reading one fails. */
const noCredentials: CredentialAccess = {
  list: async () => [],
  read: async () => Promise.reject(new Error("This browser service has no accounts.")),
};

/**
 * The browser service an eval drives: a local Chromium behind the managed browser, the HTTP
 * listener tests use, and the client Runtime would use against it.
 */
export async function startTestBrowserService(options: {
  stateDirectory: string;
  identities: readonly BrowserIdentity[];
  credentials?: CredentialAccess;
  onHandoff?: BrowserModuleOptions["onHandoff"];
  headless?: boolean;
  executablePath?: string;
  timezoneId?: TestBrowserServiceOptions["timezoneId"];
  sites?: TestBrowserServiceOptions["sites"];
  localTracing?: LocalTracing;
}) {
  const managed = await createManagedBrowser({
    stateDirectory: options.stateDirectory,
    launcher: localBrowserLauncher({
      stateDirectory: options.stateDirectory,
      headless: options.headless,
      executablePath: options.executablePath,
      timezoneId: options.timezoneId,
      sites: options.sites,
    }),
    credentials: options.credentials ?? noCredentials,
    onHandoff: options.onHandoff ?? (async () => {}),
    localTracing: options.localTracing,
  });
  try {
    const token = randomUUID() + randomUUID();
    const host = await createBrowserHost({
      module: managed.module,
      token,
      identities: () => options.identities,
      localTracing: options.localTracing,
    });
    const client = new BrowserServiceClient(host.origin, token);
    return {
      /** The client Runtime holds for this service. */
      client,
      /** Where the service listens and the token it expects, for a client in another process. */
      origin: host.origin,
      token,
      /** The browser one Runtime run sees. */
      capability: (sessionId: string, runId: string = randomUUID()) =>
        client.capability(sessionId, runId),
      async close() {
        await host.close();
        await managed.close();
      },
    };
  } catch (error) {
    await managed.close();
    throw error;
  }
}

// The declaration other packages type-check against stays true to this implementation.
startTestBrowserService satisfies typeof Signature;

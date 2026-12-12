import { randomUUID } from "node:crypto";
import type { BrowserIdentity } from "@quietlabs/browser-contract";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import type { Tracer } from "../tracing";
import type { BrowserModuleOptions, CredentialAccess } from "../module";
import { noCredentials } from "../service";
import { createManagedBrowser } from "../service/managed";
import { createBrowserHost } from "./http-host";
import { localBrowserLauncher } from "../service/local-launcher";
import type {
  startTestBrowserService as Signature,
  TestBrowserServiceOptions,
} from "./service-api";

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
  tracer?: Tracer;
  /** Shorter quiet windows for local actions without new network activity. */
  adaptiveSettle?: boolean;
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
    adaptiveSettle: options.adaptiveSettle,
    tracer: options.tracer,
  });
  try {
    const token = randomUUID() + randomUUID();
    const host = await createBrowserHost({
      module: managed.module,
      token,
      identities: () => options.identities,
      tracer: options.tracer,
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

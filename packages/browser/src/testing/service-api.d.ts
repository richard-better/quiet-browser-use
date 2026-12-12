/**
 * The eval browser service (`service.ts`) as packages outside this one see it. They type-check
 * without the DOM library this package's page scripts need, so they import this declaration;
 * `service.ts` is checked against it.
 */
import type { BrowserIdentity } from "@quietlabs/browser-contract";
import type { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import type { Tracer } from "../tracing";

export type TestBrowserServiceOptions = {
  stateDirectory: string;
  identities: readonly BrowserIdentity[];
  headless?: boolean;
  executablePath?: string;
  /**
   * The browser host's own time zone, as a sandbox's system zone is: pages run in it when their
   * run names no owner's zone. Unset, this machine's.
   */
  timezoneId?: string;
  /** Origins the eval serves itself, so a fixture site can stand at a real site's address. */
  sites?: readonly { origin: string; fetch(request: Request): Promise<Response> }[];
  /** Receives the browser's spans: each tool call and its stages, such as settle and observation. */
  tracer?: Tracer;
  /** Shorter quiet windows for local actions without new network activity. */
  adaptiveSettle?: boolean;
};

export declare function startTestBrowserService(options: TestBrowserServiceOptions): Promise<{
  /** The client Runtime holds for this service. */
  client: BrowserServiceClient;
  /** Where the service listens and the token it expects, for a client in another process. */
  origin: string;
  token: string;
  /** The browser one Runtime run sees. */
  capability(sessionId: string, runId?: string): ReturnType<BrowserServiceClient["capability"]>;
  close(): Promise<void>;
}>;

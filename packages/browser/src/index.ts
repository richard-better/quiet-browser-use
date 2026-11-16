/**
 * A browser service for model agents: Chromium behind an HTTP API of browser tools, with
 * observations, code runs, saved-login fills, live view and failure evidence.
 *
 * `startBrowser` starts it; a host plugs its own parts in through the seams below and otherwise
 * gets a working default: a headless local Chromium, no saved logins, no tracing and the default
 * scrubber. `@quietlabs/browser-contract` holds the tools, the result types and the client.
 */
export {
  startBrowser,
  authorizedRequest,
  loadAdBlocker,
  noCredentials,
  type BrowserService,
  type StartBrowserOptions,
} from "./service";

// Launchers: which Chromium the service drives.
export { cdpBrowserLauncher, type BrowserLauncher, type OpenedBrowser } from "./service/managed";
export { localBrowserLauncher, type LocalBrowserOptions } from "./service/local-launcher";
export type { AccountLease } from "./service/account-sessions";
export type { BrowserContextOptions } from "./module";

// Credentials: saved logins the trusted sign-in step fills. Payment cards fill through the
// client's `fillPaymentCredential`, outside the model's tools.
export type { CredentialAccess, ListedAccount, AccountRecord } from "./module";
export {
  grantedBrowserCredentials,
  savedLoginSource,
  type CredentialSummary,
  type GrantedCredentialSource,
} from "./service/credentials";

// Scrubbing and tracing.
export { defaultScrubber, type Scrubber } from "./scrubber";
export type { Tracer, TraceSpan, TraceOutcome, TraceAttributes } from "./tracing";

// The module itself, for a host that mounts it without the HTTP service.
export { BrowserModule, type BrowserModuleOptions, type BrowserSessions } from "./module";

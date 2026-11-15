/**
 * The browser service's entry point as the Quiet binary sees it. The binary type-checks
 * without the DOM library this package's page scripts need, so it imports this declaration;
 * `service.ts` is typed against it.
 */
export declare function runBrowserService(
  source?: NodeJS.ProcessEnv,
): Promise<{ stop(): Promise<void> }>;

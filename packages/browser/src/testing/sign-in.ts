import type { BrowserCapability } from "@quietlabs/browser-contract";

/**
 * A sign-in as the runtime performs one once it is approved: resolve the login, then fill exactly
 * that target. Without a single login it returns what the browser answered instead.
 */
export async function signIn(browser: BrowserCapability, input: { tab: string; account?: string }) {
  const resolved = await browser.execute("browser_login_target", input);
  if (!resolved.loginTarget) return resolved;
  const { account, origin, revision } = resolved.loginTarget;
  return browser.execute("browser_fill_login", {
    tab: input.tab,
    target: { account, origin, revision },
  });
}

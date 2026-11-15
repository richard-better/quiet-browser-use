import type { BrowserContext } from "patchright";
import type { BrowserIdentity } from "@quietlabs/browser-contract";
import { AccountSessionPool } from "../service/account-sessions";

/**
 * The account-session pool production uses, over contexts a test made: every account profile of
 * an identity leases that identity's context, which outlives the lease, and each temporary
 * session gets a new context from `temporaryContext`, closed when the task releases it.
 */
export function testSessions(options: {
  contexts?: Partial<Record<Exclude<BrowserIdentity, "temporary">, BrowserContext>>;
  temporaryContext(): Promise<BrowserContext>;
}) {
  return new AccountSessionPool(async (profile, identity) => {
    if (!profile) {
      const context = await options.temporaryContext();
      return { context, close: () => context.close() };
    }
    const context = identity === "temporary" ? undefined : options.contexts?.[identity];
    if (!context) throw new Error("This identity's browser is unavailable.");
    return { context, close: async () => {} };
  });
}

import { createHash } from "node:crypto";
import type { BrowserContext } from "patchright";
import type { BrowserAccountScope, BrowserIdentity } from "@quietlabs/browser-contract";
import type { BrowserContextOptions, BrowserSessions } from "../module";

/** A context and the way to end it; a CDP-connected profile also has a connection to drop. */
export type AccountLease = { context: BrowserContext; close(): Promise<void> };
type Lease = { taskId: string; context: Promise<AccountLease>; opened?: AccountLease };

/**
 * Persistent identity/account profiles have one task owner; temporary sessions are disposable.
 * `launch` opens a lease: an account profile's context when `profile` names one, else a
 * temporary context, set up with the acquiring task's `options`.
 */
export class AccountSessionPool implements BrowserSessions {
  private readonly leases = new Map<string, Lease>();
  private readonly releasing = new Set<string>();
  private closed = false;

  constructor(
    private readonly launch: (
      profile: string | undefined,
      identity: BrowserIdentity,
      options: BrowserContextOptions,
    ) => Promise<AccountLease>,
  ) {}

  async acquire(
    taskId: string,
    identity: BrowserIdentity,
    scope: BrowserAccountScope,
    options: BrowserContextOptions = {},
  ) {
    const url = new URL(scope.origin);
    if (
      !taskId ||
      !["owner", "agent", "temporary"].includes(identity) ||
      !["http:", "https:"].includes(url.protocol) ||
      url.origin !== scope.origin ||
      (scope.account !== undefined && !scope.account) ||
      (identity === "temporary" && scope.account !== undefined)
    )
      throw new Error("Invalid browser account scope.");
    if (this.closed || this.releasing.has(taskId)) throw new Error("Browser session is closed.");
    const persistent = identity !== "temporary";
    const key = createHash("sha256")
      .update(
        JSON.stringify(
          persistent
            ? [identity, scope.origin, scope.account]
            : [identity, scope.origin, null, taskId],
        ),
      )
      .digest("hex");
    let lease = this.leases.get(key);
    if (lease?.opened?.context.browser()?.isConnected() === false) {
      // The browser behind this lease is gone, so no task can use it again. Open a new one.
      this.leases.delete(key);
      void lease.opened.close().catch(() => {});
      lease = undefined;
    }
    if (lease && lease.taskId !== taskId)
      throw new Error(
        "This account is controlled by another task. Finish that task before attaching.",
      );
    if (!lease) {
      // Reserve before awaiting launch so competing admissions cannot share a profile.
      const context = Promise.resolve().then(() =>
        this.launch(persistent ? key : undefined, identity, options),
      );
      lease = { taskId, context };
      this.leases.set(key, lease);
      const reserved = lease;
      void context.then(
        (opened) => {
          reserved.opened = opened;
        },
        () => {
          if (this.leases.get(key) === reserved) this.leases.delete(key);
        },
      );
    }
    return (await lease.context).context;
  }

  async release(taskId: string) {
    this.releasing.add(taskId);
    try {
      const leases = [...this.leases].filter(([, lease]) => lease.taskId === taskId);
      await Promise.all(
        leases.map(async ([key, lease]) => {
          const opened = await lease.context.catch(() => undefined);
          if (opened) await opened.close();
          if (this.leases.get(key) === lease) this.leases.delete(key);
        }),
      );
    } finally {
      this.releasing.delete(taskId);
    }
  }

  async close() {
    this.closed = true;
    await Promise.all(
      [...new Set([...this.leases.values()].map((lease) => lease.taskId))].map((taskId) =>
        this.release(taskId),
      ),
    );
  }
}

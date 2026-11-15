import { describe, expect, test } from "bun:test";
import { quietCommandSchema } from "./commands";
import { repositorySyncStatusSchema } from "./repository-sync";

describe("repository sync status", () => {
  test("a status round-trips", () => {
    const status = {
      state: "syncing",
      remote: { owner: "richard-better", name: "quiet-personal" },
      lastSyncedAt: 1_700_000_000_000,
      lastError: null,
      resolverThreadId: null,
    };
    expect(repositorySyncStatusSchema.parse(status)).toEqual(status);
  });

  test("an unknown state is rejected", () => {
    expect(() =>
      repositorySyncStatusSchema.parse({
        state: "exploding",
        remote: null,
        lastSyncedAt: null,
        lastError: null,
        resolverThreadId: null,
      }),
    ).toThrow();
  });

  test("the owner commands carry only an idempotency key", () => {
    for (const type of ["repositorySync.syncNow", "repositorySync.restoreFromRemote"]) {
      expect(quietCommandSchema.parse({ type, idempotencyKey: "k1" })).toMatchObject({ type });
    }
  });
});

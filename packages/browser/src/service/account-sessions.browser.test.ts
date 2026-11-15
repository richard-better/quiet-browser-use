import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, type BrowserContext } from "patchright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountSessionPool, type AccountLease } from "./account-sessions";
import type { BrowserIdentity } from "@quietlabs/browser-contract";

test("account profiles isolate cookies, reject competing tasks, persist on release and discard temporary sessions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-account-pool-"));
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  const pool = new AccountSessionPool(async (profile) => {
    const context = profile
      ? await chromium.launchPersistentContext(join(directory, profile), {
          headless: true,
          channel: "chromium",
          executablePath: process.env.QUIET_TEST_CHROME,
        })
      : await browser.newContext();
    return { context, close: () => context.close() };
  });
  const origin = "https://accounts.example.test";
  try {
    const work = await pool.acquire("a", "owner", { origin, account: "work" });
    const personal = await pool.acquire("b", "owner", { origin, account: "personal" });
    await work.addCookies([
      {
        name: "identity",
        value: "work",
        url: origin,
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    await personal.addCookies([{ name: "identity", value: "personal", url: origin }]);
    assert.equal((await work.cookies(origin))[0]?.value, "work");
    assert.equal((await personal.cookies(origin))[0]?.value, "personal");
    await assert.rejects(pool.acquire("b", "owner", { origin, account: "work" }), /another task/);
    const otherSite = await pool.acquire("b", "owner", {
      origin: "https://other.example.test",
      account: "work",
    });
    assert.deepEqual(await otherSite.cookies(origin), []);
    await pool.release("a");
    const next = await pool.acquire("c", "owner", { origin, account: "work" });
    assert.equal((await next.cookies(origin))[0]?.value, "work");
    const unknown = await pool.acquire("d", "temporary", { origin });
    await unknown.addCookies([{ name: "identity", value: "discard", url: origin }]);
    const isolated = await pool.acquire("e", "temporary", { origin });
    assert.deepEqual(await isolated.cookies(origin), []);
    await pool.release("d");
    assert.deepEqual(await (await pool.acquire("d", "temporary", { origin })).cookies(origin), []);
    await assert.rejects(pool.acquire("f", "temporary", { origin, account: "work" }), /Invalid/);
  } finally {
    await pool.close();
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("reservation fences concurrent launches and release waits for acquisition", async (t) => {
  const cases: { identity: BrowserIdentity; account?: string }[] = [
    { identity: "owner", account: "work" },
    { identity: "owner" },
    { identity: "agent" },
  ];
  for (const { identity, account } of cases) {
    await t.test(`${identity} ${account ?? "default"}`, async () => {
      let ready!: (lease: AccountLease) => void;
      let closes = 0;
      let launches = 0;
      const pool = new AccountSessionPool(() => {
        launches++;
        return new Promise<AccountLease>((resolve) => {
          ready = resolve;
        });
      });
      const scope = { origin: "https://example.test", account };
      const acquiring = pool.acquire("a", identity, scope);
      await assert.rejects(pool.acquire("b", identity, scope), /another task/);
      const releasing = pool.release("a");
      await assert.rejects(pool.acquire("a", identity, scope), /closed/);
      // SAFETY: The pool only calls close on this controlled pending-launch test boundary.
      ready({
        context: {} as BrowserContext,
        close: async () => {
          closes++;
        },
      });
      await acquiring;
      await releasing;
      assert.equal(launches, 1);
      assert.equal(closes, 1);
      await pool.close();
      await assert.rejects(pool.acquire("a", identity, scope), /closed/);
    });
  }
});

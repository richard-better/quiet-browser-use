import { OwnerInputNotDispatchedError, type OwnerSnapshot } from "@quietlabs/browser-contract";
import { captureVisual } from "../module/observation/visual";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "patchright";
import { BrowserModule } from "../module";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { createBrowserHost } from "../testing/http-host";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";
import { signIn } from "../testing/sign-in";

async function ownerInputWithRefresh(
  page: Page,
  snapshot: () => Promise<OwnerSnapshot>,
  operation: (view: OwnerSnapshot) => Promise<void>,
) {
  for (let attempt = 0; ; attempt++) {
    let view: OwnerSnapshot | undefined;
    try {
      view = await snapshot();
      await operation(view);
      return view;
    } catch (error) {
      if (view && process.env.QUIET_OWNER_DIAGNOSTICS) {
        const directory = process.env.QUIET_OWNER_DIAGNOSTICS;
        await mkdir(directory, { recursive: true });
        const prefix = String(Date.now());
        await writeFile(join(directory, prefix + "-before.jpg"), Buffer.from(view.data, "base64"));
        const after = await captureVisual(page);
        await writeFile(
          join(directory, prefix + "-after.jpg"),
          Buffer.from(after.screenshot.data, "base64"),
        );
      }
      if (!(error instanceof OwnerInputNotDispatchedError) || attempt === 4) throw error;
    }
  }
}

test("owner transport signs into the exact task tab and rejects stale frames, generations and sessions", async () => {
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
    headless: process.env.QUIET_TEST_HEADED !== "1",
  });
  const owner = await browser.newContext();
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-owner-handoff-"));
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { owner }, temporaryContext: () => browser.newContext() }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "synthetic-owner-handoff-token-1234567890";
  const host = await createBrowserHost({ module, token, identities: () => ["owner"] });
  const client = new BrowserServiceClient(host.origin, token).capability("session", "run");
  try {
    await assert.rejects(client.handoffs(), /unavailable/);
    const opened = await client.execute("browser_open", {
      identity: "owner",
      url: fixture.origin,
      account: "work-account",
    });
    assert.equal(opened.status, "succeeded");
    const tab = opened.tab!;
    const handoff = await client.takeover(tab, "Complete sign-in and MFA");
    assert.equal(handoff.accountScope?.account, "work-account");
    assert.equal(handoff.url, fixture.origin + "/");
    assert.deepEqual(await client.handoffs(), [handoff]);
    const restored = new BrowserServiceClient(host.origin, token).capability("session", "run");
    assert.deepEqual(await restored.handoffs(), [handoff]);
    const unrelated = new BrowserServiceClient(host.origin, token).capability(
      "session",
      "missing-run",
    );
    await assert.rejects(unrelated.handoffs(), /unavailable/);
    assert.equal(
      (await client.execute("browser_act", { tab, action: { type: "reload" } })).status,
      "failed",
    );
    const page = owner.pages()[0]!;
    const input = async (action: Parameters<typeof client.ownerInput>[3]) => {
      const snapshot = await ownerInputWithRefresh(
        page,
        () => client.ownerSnapshot(tab, handoff.generation),
        (view) => client.ownerInput(tab, handoff.generation, view.id, action),
      );
      // A JPEG starts with its start-of-image marker.
      assert.ok(
        Buffer.from(snapshot.data, "base64")
          .subarray(0, 3)
          .equals(Buffer.from([0xff, 0xd8, 0xff])),
      );
      await assert.rejects(
        client.ownerInput(tab, handoff.generation, snapshot.id, action),
        OwnerInputNotDispatchedError,
      );
    };
    const click = async (label: string) => {
      const bounds = await page.getByLabel(label).boundingBox();
      assert.ok(bounds);
      await input({
        type: "click",
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      });
    };
    await click("Email");
    await input({ type: "type", text: "work@example.test" });
    await click("Password");
    await input({ type: "type", text: "fixture-work-9x" });
    await input({ type: "press", key: "Enter" });
    await page.waitForURL(fixture.origin + "/documents");
    const fresh = await client.resume(tab, handoff.generation);
    assert.match(fresh.text, /work@example.test/);
    assert.deepEqual(await client.handoffs(), []);
    assert.equal((await signIn(client, { tab })).signedInAs, "work-account");
    const next = await client.takeover(tab, "Review invoice");
    await assert.rejects(client.resume(tab, handoff.generation));
    await assert.rejects(client.ownerSnapshot(tab, handoff.generation));
    const snapshot = await client.ownerSnapshot(tab, next.generation);
    await page.goto(fixture.origin + "/help");
    await assert.rejects(
      client.ownerInput(tab, next.generation, snapshot.id, { type: "click", x: 10, y: 10 }),
    );
    const denied = await fetch(host.origin + `/runs/${handoff.taskId}/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "another-session", tab, generation: next.generation }),
    });
    assert.equal(denied.status, 404);
    const missingGeneration = await fetch(host.origin + `/runs/${handoff.taskId}/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "session", tab }),
    });
    assert.equal(missingGeneration.status, 400);
    await client.resume(tab, next.generation);
    const upload = { id: crypto.randomUUID(), name: "source.csv", bytes: Buffer.from("source") };
    assert.equal((await client.uploadArtifact(upload)).name, "source.csv");
    await client.takeover(tab, "Cancel pending owner help");
    await client.discard();
    assert.equal(page.isClosed(), true);
    await client.discard();
    await unrelated.discard();
    await assert.rejects(client.takeover(tab, "late"), /unavailable/);
  } finally {
    await host.close();
    await module.close();
    await browser.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("MFA requests owner control automatically and resumes the same account after verification", async () => {
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  const owner = await browser.newContext();
  const fixture = await createBrowserFixture();
  const directory = await mkdtemp(join(tmpdir(), "quiet-mfa-handoff-"));
  const module = new BrowserModule({
    sessions: testSessions({ contexts: { owner }, temporaryContext: () => browser.newContext() }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 500,
    onHandoff: async () => {},
  });
  const task = module.bind("mfa", ["owner"]);
  try {
    const opened = await task.execute("browser_open", {
      identity: "owner",
      account: "work-account",
      url: fixture.origin,
    });
    const page = owner.pages()[0]!;
    await page.route(
      fixture.origin + "/login",
      async (route) =>
        route.fulfill({
          response: await route.fetch(),
          contentType: "text/html",
          body: "<h1>Verify sign-in</h1><form onsubmit=\"event.preventDefault();if(document.querySelector('input').value==='123456')location.href=&quot;/documents&quot;\"><label>Verification code<input autocomplete=\"one-time-code\"></label><button>Verify</button></form>",
        }),
      { times: 1 },
    );
    const attempt = await signIn(task, { tab: opened.tab! });
    assert.equal(attempt.status, "needs_owner");
    assert.ok(attempt.handoff);
    assert.equal(attempt.handoff.accountScope?.account, "work-account");
    assert.equal(
      (await task.execute("browser_act", { tab: opened.tab!, action: { type: "reload" } })).status,
      "failed",
    );
    const generation = attempt.handoff.generation;
    const bounds = await page.getByLabel("Verification code").boundingBox();
    assert.ok(bounds);
    await ownerInputWithRefresh(
      page,
      () => module.ownerSnapshot("mfa", opened.tab!, generation),
      (view) =>
        module.ownerInput("mfa", opened.tab!, generation, view.id, {
          type: "click",
          x: bounds.x + 5,
          y: bounds.y + 5,
        }),
    );
    await ownerInputWithRefresh(
      page,
      () => module.ownerSnapshot("mfa", opened.tab!, generation),
      (view) =>
        module.ownerInput("mfa", opened.tab!, generation, view.id, {
          type: "type",
          text: "123456",
        }),
    );
    await ownerInputWithRefresh(
      page,
      () => module.ownerSnapshot("mfa", opened.tab!, generation),
      (view) =>
        module.ownerInput("mfa", opened.tab!, generation, view.id, {
          type: "press",
          key: "Enter",
        }),
    );
    await page.locator("#account").waitFor();
    assert.match((await module.resume("mfa", opened.tab!, generation)).text, /work@example.test/);
    assert.equal(
      (await task.execute("browser_accounts", { tab: opened.tab! })).signedInAs,
      "work-account",
    );
    await owner.clearCookies();
    await task.execute("browser_act", { tab: opened.tab!, action: { type: "reload" } });
    assert.equal((await task.execute("browser_accounts", { tab: opened.tab! })).signedInAs, null);
    assert.equal((await signIn(task, { tab: opened.tab! })).signedInAs, "work-account");
  } finally {
    await module.close();
    await browser.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const ending of ["the tab closes", "the task finishes"] as const)
  test(`a takeover still waiting for the agent's action when ${ending} never hands the tab to the owner`, async () => {
    const browser = await chromium.launch({
      channel: "chromium",
      executablePath: process.env.QUIET_TEST_CHROME,
      headless: process.env.QUIET_TEST_HEADED !== "1",
    });
    const fixture = await createBrowserFixture();
    const directory = await mkdtemp(join(tmpdir(), "quiet-takeover-release-"));
    const handedOff: string[] = [];
    const context = await browser.newContext();
    const module = new BrowserModule({
      sessions: testSessions({ temporaryContext: async () => context }),
      credentials: fixture.credentials,
      artifactDirectory: directory,
      onHandoff: async (handoff) => void handedOff.push(handoff.id),
    });
    const task = module.bind("takeover-release", ["temporary"]);
    try {
      const opened = await task.execute("browser_open", {
        identity: "temporary",
        url: fixture.origin + "/help",
      });
      assert.equal(opened.status, "succeeded");
      const tab = opened.tab!;
      const page = context.pages()[0]!;
      const reloading = Promise.withResolvers<void>();
      const reloaded = Promise.withResolvers<void>();
      await page.route(fixture.origin + "/help", async (route) => {
        reloading.resolve();
        await reloaded.promise;
        await route.continue().catch(() => {});
      });
      const action = task.execute("browser_act", { tab, action: { type: "reload" } });
      await reloading.promise;

      const takeover = module.takeControl("takeover-release", tab).then(
        () => "handed off",
        () => "refused",
      );
      if (ending === "the tab closes") await page.close();
      const finishing = ending === "the task finishes" ? module.finish("takeover-release") : null;
      reloaded.resolve();
      await action;
      await takeover;
      await finishing;

      assert.deepEqual(module.handoffs("takeover-release"), []);
      assert.deepEqual(handedOff, []);
    } finally {
      await module.close();
      await browser.close();
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

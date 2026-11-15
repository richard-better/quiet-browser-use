import { createServer, type IncomingMessage } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { BrowserResult } from "@quietlabs/browser-contract";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { matchesFakeRoute } from "@quietlabs/development-support/fake-server";
import { createBrowserHost } from "../testing/http-host";
import { browserModuleTests } from "../testing/module-tests";
import { signIn } from "../testing/sign-in";

const suite = browserModuleTests();
const { setup, tab, ref, open, measured } = suite;

/** A proxy's port is lent by the system, so another client on the machine may still call it. */
function isServiceCall(request: IncomingMessage) {
  return matchesFakeRoute(["POST /runs*"], request.method ?? "", request.url ?? "/");
}

test("local transport preserves task grants, artifacts and run completion", async () => {
  const s = await setup();
  const token = "fixture-browser-host-token-0123456789abcdef";
  const host = await createBrowserHost({
    module: s.module,
    token,
    identities: () => ["owner"],
  });
  const client = new BrowserServiceClient(host.origin, token);
  const a = client.capability("session-a", "run-a");
  try {
    assert.equal(
      (await a.execute("browser_open", { identity: "agent", url: suite.fixture.origin })).status,
      "failed",
    );
    const opened = await open(a, "/");
    assert.ok(measured(opened).spans.some((span) => span.stage === "navigation"));
    const authenticated = await signIn(a, {
      tab: tab(opened),
      account: "work-account",
    });
    const [, downloaded] = await Promise.all([
      s.owner.pages()[0]!.waitForEvent("download"),
      a.execute("browser_act", {
        tab: tab(opened),
        action: { type: "click", target: ref(authenticated, "September invoice") },
      }),
    ]);
    assert.equal(downloaded.status, "succeeded");
    const completed = await a.execute("browser_tabs", {});
    assert.equal(completed.status, "succeeded");
    const artifactId = completed.artifacts?.[0]?.id;
    assert.ok(artifactId);
    assert.equal(
      (await a.readArtifact(artifactId)).toString(),
      "account,month,total\nwork@example.test,September,42\n",
    );
    const wrongTask = client.capability("session-b", "run-b");
    assert.equal(
      (await wrongTask.execute("browser_observe", { tab: tab(opened) })).status,
      "failed",
    );
    const denied = await fetch(new URL("/runs", host.origin), {
      method: "POST",
      body: JSON.stringify({ sessionId: "untrusted", runId: "untrusted" }),
    });
    assert.equal(denied.status, 401);
    await a.finish();
    assert.equal((await a.execute("browser_tabs", {})).status, "failed");
    assert.equal((await a.readArtifact(artifactId)).toString().includes("September"), true);
    assert.equal(
      (await client.capability("session-a", "run-a").execute("browser_tabs", {})).status,
      "failed",
    );
  } finally {
    await host.close();
    await s.module.close();
    await s.close();
  }
});

test("authenticated internal payment route forwards opaque credential fill and rejects wrong origin", async () => {
  const s = await setup();
  const token = "fixture-browser-host-token-0123456789abcdef";
  const host = await createBrowserHost({
    module: s.module,
    token,
    identities: () => ["owner"],
  });
  const client = new BrowserServiceClient(host.origin, token);
  const a = client.capability("payment-session", "payment-run");
  try {
    const opened = await a.execute("browser_open", {
      url: suite.fixture.origin + "/payment",
      identity: "owner",
    });
    const id = tab(opened);
    await a.fillPaymentCredential(id, suite.fixture.origin, {
      type: "card",
      number: "4242424242424242",
      cvc: "123",
      exp_month: 6,
      exp_year: 2029,
    });
    await assert.rejects(
      a.fillPaymentCredential(id, "https://other.example", {
        type: "card",
        number: "4242424242424242",
        cvc: "123",
        exp_month: 6,
        exp_year: 2029,
      }),
      /^Error: Payment destination changed\.$/,
    );
    // Only the browser's own explanations cross the host; other failures stay generic.
    await assert.rejects(
      a.fillPaymentCredential(id, suite.fixture.origin, {
        type: "card",
        number: "not-a-card",
        cvc: "123",
        exp_month: 6,
        exp_year: 2029,
      }),
      /^Error: Browser request failed \(400\)\.$/,
    );
    const denied = await fetch(new URL("/runs", host.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "payment-session", runId: "payment-run" }),
    });
    assert.equal(denied.status, 401);
  } finally {
    await host.close();
    await s.module.close();
    await s.close();
  }
});

test("lost action response is uncertain and the mutation is not automatically repeated", async () => {
  const s = await setup();
  const token = "fixture-browser-host-token-0123456789abcdef";
  const host = await createBrowserHost({
    module: s.module,
    token,
    identities: () => ["owner"],
  });
  let loseResponse = false;
  let dropped = 0;
  const proxy = createServer(async (request, response) => {
    if (!isServiceCall(request)) return void response.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const result = await fetch(new URL(request.url ?? "/", host.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: Buffer.concat(chunks),
    });
    const body = await result.text();
    if (loseResponse) {
      loseResponse = false;
      dropped++;
      response.destroy();
      return;
    }
    response.writeHead(result.status, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(proxy.address());
  const a = new BrowserServiceClient(`http://127.0.0.1:${port}`, token).capability(
    "session",
    "run",
  );
  try {
    const opened = await open(a, "/controls");
    loseResponse = true;
    const result = await a.execute("browser_act", {
      tab: tab(opened),
      action: { type: "fill", target: ref(opened, "Message"), text: "committed once" },
    });
    assert.equal(result.status, "uncertain");
    assert.equal(dropped, 1);
    assert.equal(await s.owner.pages()[0]!.getByLabel("Message").inputValue(), "committed once");
    assert.equal((await a.execute("browser_observe", { tab: tab(opened) })).status, "succeeded");
    const interrupted = new BrowserServiceClient(`http://127.0.0.1:${port}`, token).capability(
      "lost-session",
      "lost-run",
    );
    loseResponse = true;
    assert.equal((await interrupted.execute("browser_tabs", {})).status, "failed");
    await interrupted.finish();
    const replay = new BrowserServiceClient(`http://127.0.0.1:${port}`, token).capability(
      "lost-session",
      "lost-run",
    );
    assert.equal((await replay.execute("browser_tabs", {})).status, "failed");
  } finally {
    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => (error ? reject(error) : resolve())),
    );
    await host.close();
    await s.module.close();
    await s.close();
  }
});

test("a restarted host permits explicit reobservation without replaying an interrupted submission", async () => {
  let submissions = 0;
  const site = createServer((request, response) => {
    if (request.method === "POST") submissions++;
    response.setHeader("content-type", "text/html");
    response.end(
      `<h1>Committed submissions: ${submissions}</h1><form method="post"><button>Commit once</button></form>`,
    );
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const sitePort = z.object({ port: z.number() }).parse(site.address()).port;
  const url = `http://127.0.0.1:${sitePort}`;
  let s = await setup();
  const token = "fixture-browser-host-token-0123456789abcdef";
  const startHost = () =>
    createBrowserHost({ module: s.module, token, identities: () => ["owner"] });
  let host = await startHost();
  let loseResponse = false;
  let holdMissing = false;
  const missingHeld = Promise.withResolvers<void>();
  const releaseMissing = Promise.withResolvers<void>();
  const proxy = createServer(async (request, response) => {
    if (!isServiceCall(request)) return void response.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const result = await fetch(new URL(request.url ?? "/", host.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: Buffer.concat(chunks),
    });
    const body = await result.text();
    if (holdMissing && result.status === 404) {
      holdMissing = false;
      missingHeld.resolve();
      await releaseMissing.promise;
    }
    if (loseResponse) {
      loseResponse = false;
      response.destroy();
    } else response.writeHead(result.status, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const port = z.object({ port: z.number() }).parse(proxy.address()).port;
  const client = new BrowserServiceClient(`http://127.0.0.1:${port}`, token);
  const capability = client.capability("restart-session", "restart-run");
  try {
    const abandoned = client.capability("restart-session", "abandoned-run");
    assert.equal((await abandoned.execute("browser_tabs", {})).status, "succeeded");
    const opened = await capability.execute("browser_open", { identity: "owner", url });
    const input = {
      tab: tab(opened),
      action: { type: "click", target: ref(opened, "Commit once") },
    };
    loseResponse = true;
    assert.equal((await capability.execute("browser_act", input)).status, "uncertain");
    assert.equal(submissions, 1);
    await host.close();
    await s.module.close();
    await s.close();
    s = await setup();
    host = await startHost();
    await abandoned.finish();
    assert.equal(
      (await abandoned.execute("browser_open", { identity: "owner", url })).status,
      "failed",
    );
    holdMissing = true;
    const delayedMissing = capability.execute("browser_observe", { tab: tab(opened) });
    await missingHeld.promise;
    assert.equal(
      (await capability.execute("browser_observe", { tab: tab(opened) })).status,
      "uncertain",
    );
    assert.equal((await capability.execute("browser_act", input)).status, "uncertain");
    assert.equal(submissions, 1);
    const recovered = await capability.execute("browser_open", { identity: "owner", url });
    assert.equal(recovered.status, "succeeded");
    assert.match(recovered.observation?.text ?? "", /Committed submissions: 1/);
    releaseMissing.resolve();
    assert.equal((await delayedMissing).status, "uncertain");
    assert.equal(
      (await capability.execute("browser_observe", { tab: tab(recovered) })).status,
      "succeeded",
    );
    assert.equal((await capability.execute("browser_act", input)).status, "failed");
    assert.equal(submissions, 1);
    await capability.finish();
  } finally {
    releaseMissing.resolve();
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await host.close();
    await s.module.close();
    await s.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
  }
});

test("HTTP cancellation reaches a browser action waiting for actionability", async () => {
  const s = await setup();
  const bind = s.module.bind.bind(s.module);
  let signal: AbortSignal | undefined;
  let notifyDispatch = () => {};
  const dispatched = new Promise<void>((resolve) => {
    notifyDispatch = resolve;
  });
  let finished: Promise<BrowserResult> | undefined;
  s.module.bind = (...args) => {
    const capability = bind(...args);
    return {
      execute(name, input, operationSignal) {
        const result = capability.execute(name, input, operationSignal);
        if (name === "browser_act") {
          signal = operationSignal;
          finished = result;
          notifyDispatch();
        }
        return result;
      },
    };
  };
  const token = "fixture-browser-cancel-token-0123456789abcdef";
  const host = await createBrowserHost({
    module: s.module,
    token,
    identities: () => ["owner"],
  });
  const client = new BrowserServiceClient(host.origin, token).capability(
    "cancel-session",
    "cancel-run",
  );
  const controller = new AbortController();
  let page: import("patchright").Page | undefined;
  try {
    const opened = await open(client, "/");
    page = s.owner.pages()[0]!;
    await page.setContent(
      "<button disabled onclick=\"document.body.dataset.clicked = 'yes'\">Submit fixture</button>",
    );
    const observed = await client.execute("browser_observe", { tab: tab(opened) });
    const action = client.execute(
      "browser_act",
      { tab: tab(opened), action: { type: "click", target: ref(observed, "Submit fixture") } },
      controller.signal,
    );
    await dispatched;
    assert.ok(signal, "Host must pass a cancellation signal to the browser");
    const aborted = new Promise<void>((resolve) => {
      signal!.addEventListener("abort", () => resolve(), { once: true });
    });
    controller.abort();
    await action;
    await Promise.race([
      aborted,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Host did not observe disconnection")),
          2000,
        );
        timer.unref();
      }),
    ]);
    await page.locator("button").evaluate((button) => button.removeAttribute("disabled"));
    assert.equal((await finished)?.status, "failed");
    assert.equal(await page.locator("body").getAttribute("data-clicked"), null);
  } finally {
    controller.abort();
    await page
      ?.locator("button")
      .evaluate((button) => button.removeAttribute("disabled"))
      .catch(() => {});
    await finished;
    await client.finish();
    await host.close();
    await s.module.close();
    await s.close();
  }
});

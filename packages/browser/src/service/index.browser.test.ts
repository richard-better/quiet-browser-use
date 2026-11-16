import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "patchright";
import { z } from "zod";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import { authorizedRequest, cdpBrowserLauncher, startBrowser, type BrowserService } from "./index";
import { grantedBrowserCredentials, savedLoginSource } from "./credentials";

/**
 * Runs the service path a host uses: a Chromium that only exposes CDP on loopback, the service
 * mounted as a Web handler (no listener of its own), and saved logins. This file runs
 * under both `node --test` and `bun test`.
 */
test(
  "the service fills a saved login only on the origin it was granted for",
  { timeout: 120_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "quiet-service-"));
    const submissions: { host: string; username: string | null; password: string | null }[] = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      if (request.method === "GET" && url.pathname === "/login") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          '<!doctype html><title>Sign in</title><form method="post" action="/session"><label>Email<input type="email" name="username" autocomplete="username"></label><label>Password<input type="password" name="password"></label><button type="submit">Log in</button></form>',
        );
        return;
      }
      // A form whose username field is a plain text input, as many sites write it.
      if (request.method === "GET" && url.pathname === "/plain") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          '<!doctype html><title>Plain</title><form method="post" action="/session"><label>Username<input type="text" name="username" id="username"></label><label>Password<input type="password" name="password"></label><button type="submit">Login</button></form>',
        );
        return;
      }
      // A form a script renders after the page has loaded, as slow sign-in pages do.
      if (request.method === "GET" && url.pathname === "/late") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          '<!doctype html><title>Late</title><div id="slot"></div><script>setTimeout(() => { document.getElementById("slot").innerHTML = \'<form method="post" action="/session"><input type="text" name="username"><input type="password" name="password"><button type="submit">Login</button></form>\'; }, 700);</script>',
        );
        return;
      }
      // Two text fields beside the password: which one is the username is a guess.
      if (request.method === "GET" && url.pathname === "/ambiguous") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          '<!doctype html><title>Ambiguous</title><form method="post" action="/session"><input type="text" name="company"><input type="text" name="username"><input type="password" name="password"><button type="submit">Login</button></form>',
        );
        return;
      }
      if (request.method === "POST" && url.pathname === "/session") {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const fields = new URLSearchParams(body);
          submissions.push({
            host: request.headers.host ?? "",
            username: fields.get("username"),
            password: fields.get("password"),
          });
          response.writeHead(303, { location: "/documents" }).end();
        });
        return;
      }
      response.writeHead(404).end();
    });
    await listen(server);
    // SAFETY: a server listening on a TCP host reports its AddressInfo, never a pipe path.
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    const otherOrigin = `http://localhost:${port}`;
    const chrome = await startChromium(directory);
    const loginSecret = "fixture-library-password-7q";
    const service = await startBrowser({
      launcher: cdpBrowserLauncher({ endpoint: async () => chrome.endpoint }),
      // Saved logins for the agent identity, as a login store answers them.
      credentials: grantedBrowserCredentials((_taskId, identity) =>
        identity === "agent"
          ? savedLoginSource({
              list: async () => [
                {
                  access: "review",
                  credentialId: "00000000-0000-4000-8000-000000000001",
                  name: "Fixture login",
                  revision: "r1",
                  username: "richard@example.test",
                  uris: [{ uri: `${origin}/login` }],
                },
              ],
              async password(id) {
                if (id !== "00000000-0000-4000-8000-000000000001")
                  throw new Error("Login not found.");
                return loginSecret;
              },
            })
          : undefined,
      ),
      stateDirectory: join(directory, "state"),
      adBlocker: PlaywrightBlocker.empty(),
    });
    try {
      // The sandbox's Chromium starts on a data: page. Browser tools only open HTTP(S) URLs, so the
      // harness moves the browser there over CDP before the task runs.
      const seed = await chromium.connectOverCDP(chrome.endpoint, { timeout: 15_000 });
      const seedPage = await (seed.contexts()[0] ?? (await seed.newContext())).newPage();
      await seedPage.goto("data:text/html,<title>Idle</title><p>idle</p>");
      assert.match(seedPage.url(), /^data:/);
      await seedPage.close();

      const sessionId = "session-library";
      const admitted = await send(service, "/runs", { sessionId, runId: "run-library" });
      const { id: runId } = z.object({ id: z.string() }).parse(await admitted.json());
      const tool = async (name: string, input: ToolInput) => {
        const response = await send(service, `/runs/${runId}/tools`, { sessionId, name, input });
        return { status: response.status, body: toolResult.parse(await response.json()) };
      };

      const signInTo = async (tab: string | undefined, account?: string) => {
        const input = account ? { tab, account } : { tab };
        const resolved = await tool("browser_login_target", input);
        const target = resolved.body.loginTarget;
        if (!target) return resolved;
        return tool("browser_fill_login", {
          tab,
          target: {
            account: target.account,
            origin: target.origin,
            revision: target.revision,
          },
        });
      };

      const matching = await tool("browser_open", {
        identity: "agent",
        url: `${origin}/login`,
      });
      assert.equal(matching.body.status, "succeeded");
      const signIn = await signInTo(matching.body.tab);
      assert.equal(signIn.body.status, "uncertain");
      assert.deepEqual(submissions, [
        { host: `127.0.0.1:${port}`, username: "richard@example.test", password: loginSecret },
      ]);

      const mismatching = await tool("browser_open", {
        identity: "agent",
        url: `${otherOrigin}/login`,
        newTab: true,
      });
      assert.equal(mismatching.body.status, "succeeded");
      const refused = await signInTo(mismatching.body.tab);
      assert.equal(refused.body.status, "needs_owner");
      const named = await signInTo(mismatching.body.tab, "00000000-0000-4000-8000-000000000001");
      assert.equal(named.body.status, "failed");
      assert.equal(
        submissions.filter((entry) => entry.host !== `127.0.0.1:${port}`).length,
        0,
        "the password must never reach a page on another origin",
      );
      assert.equal(submissions.length, 1);

      const plain = await tool("browser_open", {
        identity: "agent",
        url: `${origin}/plain`,
        newTab: true,
      });
      assert.equal(plain.body.status, "succeeded");
      const plainSignIn = await signInTo(plain.body.tab);
      assert.notEqual(plainSignIn.body.status, "needs_owner");
      assert.deepEqual(submissions.at(-1), {
        host: `127.0.0.1:${port}`,
        username: "richard@example.test",
        password: loginSecret,
      });

      const late = await tool("browser_open", {
        identity: "agent",
        url: `${origin}/late`,
        newTab: true,
      });
      assert.equal(late.body.status, "succeeded");
      const lateSignIn = await signInTo(late.body.tab);
      assert.notEqual(lateSignIn.body.status, "needs_owner");
      assert.equal(submissions.length, 3, "a form rendered after load is still filled");

      const ambiguous = await tool("browser_open", {
        identity: "agent",
        url: `${origin}/ambiguous`,
        newTab: true,
      });
      assert.equal(ambiguous.body.status, "succeeded");
      const guessed = await signInTo(ambiguous.body.tab);
      assert.equal(guessed.body.status, "needs_owner");
      assert.equal(submissions.length, 3, "an ambiguous form is never filled");

      const finished = await send(service, `/runs/${runId}/finish`, { sessionId });
      assert.equal(finished.status, 200);
      await service.stop();
      assert.equal(chrome.child.exitCode, null, "stopping the service must not kill Chromium");
    } finally {
      await service.stop().catch(() => {});
      await chrome.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "the service blocks the ads and trackers its blocker names on the pages it loads",
  { timeout: 120_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "quiet-service-shields-"));
    // The page comes from 127.0.0.1 and its tracker from localhost, both from this server.
    const requested: string[] = [];
    const server = createServer((request, response) => {
      requested.push(`${request.headers.host}${request.url}`);
      if (request.url === "/tracker.js") {
        response.setHeader("content-type", "text/javascript");
        response.end('document.body.append("Tracked visitor")');
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        `<!doctype html><title>News</title><p>The council met today.</p><script src="http://localhost:${port}/tracker.js"></script>`,
      );
    });
    await listen(server);
    // SAFETY: a server listening on a TCP host reports its AddressInfo, never a pipe path.
    const port = (server.address() as { port: number }).port;
    const chrome = await startChromium(directory);
    const service = await startBrowser({
      launcher: cdpBrowserLauncher({ endpoint: async () => chrome.endpoint }),
      stateDirectory: join(directory, "state"),
      adBlocker: PlaywrightBlocker.parse("||localhost^"),
    });
    try {
      const sessionId = "session-shields";
      const admitted = await send(service, "/runs", { sessionId, runId: "run-shields" });
      const { id: runId } = z.object({ id: z.string() }).parse(await admitted.json());
      const opened = await send(service, `/runs/${runId}/tools`, {
        sessionId,
        name: "browser_open",
        input: { identity: "temporary", url: `http://127.0.0.1:${port}/news` },
      });
      assert.equal(toolResult.parse(await opened.json()).status, "succeeded");
      assert.ok(requested.includes(`127.0.0.1:${port}/news`));
      assert.deepEqual(
        requested.filter((request) => request.startsWith("localhost")),
        [],
        "the tracker the blocker names is never requested",
      );
    } finally {
      await service.stop().catch(() => {});
      await chrome.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("a host admits only requests that present its exact bearer token", () => {
  const token = "fixture-browser-service-token-0123456789";
  const request = (authorization?: string) =>
    new Request("http://browser.invalid/runs", {
      headers: authorization ? { authorization } : {},
    });
  assert.equal(authorizedRequest(request(`Bearer ${token}`), token), true);
  for (const presented of [undefined, token, `Bearer ${token}x`, `Bearer ${token.slice(1)}`])
    assert.equal(authorizedRequest(request(presented), token), false);
});

/** Posts `body` to the service's HTTP API as an authenticated host would hand it over. */
function send(service: BrowserService, path: string, body: Record<string, string | ToolInput>) {
  return service.fetch(
    new Request(new URL(path, "http://browser.invalid"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** The JSON input of a browser tool call in this test. */
type ToolInput = Record<
  string,
  string | boolean | undefined | { account: string; origin: string; revision: string }
>;

/** The parts of a browser tool result this test asserts on. */
const toolResult = z.object({
  status: z.string(),
  tab: z.string().optional(),
  loginTarget: z
    .object({ account: z.string(), origin: z.string(), revision: z.string() })
    .optional(),
});

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}

/** Headless Chromium from Patchright with a CDP port the OS picks; the endpoint is read back from disk. */
async function startChromium(directory: string) {
  const profile = join(directory, "chromium-profile");
  const child: ChildProcess = spawn(
    chromium.executablePath(),
    [
      "--headless",
      "--no-first-run",
      "--no-default-browser-check",
      // Keeps Chromium on macOS from asking for the login keychain, which blocks other Keychain use.
      "--use-mock-keychain",
      "--disable-gpu",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const deadline = Date.now() + 20_000;
  let port: string | undefined;
  while (!port && Date.now() < deadline) {
    await sleep(100);
    port = await readFile(join(profile, "DevToolsActivePort"), "utf8")
      .then((text) => text.split("\n")[0]?.trim())
      .catch(() => undefined);
  }
  if (!port) {
    child.kill("SIGKILL");
    throw new Error("Chromium did not expose a DevTools port.");
  }
  return {
    child,
    endpoint: `http://127.0.0.1:${port}`,
    async close() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
      }
    },
  };
}

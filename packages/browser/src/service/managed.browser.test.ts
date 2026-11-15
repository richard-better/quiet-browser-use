import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { BrowserIdentity, BrowserResult } from "@quietlabs/browser-contract";
import { z } from "zod";
import { createManagedBrowser } from "./managed";
import { createBrowserFixture } from "../testing/fixture";
import { localBrowserLauncher } from "../testing/local-launcher";
import { signIn } from "../testing/sign-in";

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "quiet-managed-accounts-"));
  const fixture = await createBrowserFixture();
  const options = {
    stateDirectory: directory,
    launcher: localBrowserLauncher({
      stateDirectory: directory,
      executablePath: process.env.QUIET_TEST_CHROME,
      headless: process.env.QUIET_TEST_HEADED !== "1",
    }),
    credentials: fixture.credentials,
    onHandoff: async () => {},
  };
  const hosts: Awaited<ReturnType<typeof createManagedBrowser>>[] = [];
  return {
    directory,
    fixture,
    async host() {
      const host = await createManagedBrowser(options);
      hosts.push(host);
      return host;
    },
    async close() {
      await Promise.all(hosts.map((host) => host.close()));
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// Every step launches a real Chromium or persistent profile, about half a second each: about 13
// seconds in all on an idle machine.
test(
  "managed account profiles reject competing writers and isolate selected accounts from default identities",
  { timeout: 60_000 },
  async () => {
    const s = await setup();
    try {
      const first = await s.host();
      const a = first.module.bind("first", ["owner"]);
      const input = { url: s.fixture.origin, identity: "owner", account: "work-account" };
      const opened = await a.execute("browser_open", input);
      assert.equal(opened.status, "succeeded");
      assert.equal((await signIn(a, { tab: opened.tab! })).signedInAs, "work-account");
      const competing = await s.host();
      const b = competing.module.bind("second", ["owner", "agent", "temporary"]);
      assert.equal((await b.execute("browser_open", input)).status, "failed");
      const personal = await b.execute("browser_open", { ...input, account: "personal-account" });
      assert.equal(personal.status, "succeeded");
      assert.equal((await signIn(b, { tab: personal.tab! })).signedInAs, "personal-account");
      assert.equal(
        (await signIn(b, { tab: personal.tab!, account: "work-account" })).status,
        "failed",
      );
      const artifact = {
        id: crypto.randomUUID(),
        name: "retained.txt",
        bytes: Buffer.from("Retained receipt"),
      };
      await first.module.importArtifact("first", artifact);
      await first.module.finish("first");
      assert.equal(
        (await first.module.readArtifact("first", artifact.id)).toString(),
        "Retained receipt",
      );
      const resumed = await b.execute("browser_open", {
        ...input,
        url: s.fixture.origin + "/documents",
      });
      assert.equal(resumed.status, "succeeded");
      assert.match(resumed.observation?.text ?? "", /work@example.test/);
      assert.equal((await signIn(b, { tab: resumed.tab! })).signedInAs, "work-account");
      for (const identity of ["owner", "agent", "temporary"]) {
        const empty = await b.execute("browser_open", {
          identity,
          url: s.fixture.origin + "/documents",
        });
        assert.equal(empty.observation?.title, "Account sign in");
      }
    } finally {
      await s.close();
    }
  },
);

async function createCodeLoginFixture() {
  const sessions = new Map<string, string>();
  // Both ports accept the same cookies, so a shared profile would leak a login across origins.
  const servers = Array.from({ length: 2 }, () =>
    createServer(async (request, response) => {
      const session = request.headers.cookie?.match(/code_session=([^;]+)/)?.[1];
      const account = session ? sessions.get(session) : undefined;
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/login" && request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const code = new URLSearchParams(Buffer.concat(chunks).toString()).get("code");
        if (!code || !["owner-code", "agent-code", "temporary-code"].includes(code)) {
          response.writeHead(401).end("Invalid code");
          return;
        }
        const token = crypto.randomUUID();
        sessions.set(token, code);
        response.setHeader(
          "set-cookie",
          `code_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
        );
        response.writeHead(303, { location: "/documents" }).end();
        return;
      }
      response.end(
        "<!doctype html>" +
          (account
            ? `<title>Code account</title><p>Signed in as ${account}</p>`
            : '<title>Code sign in</title><form method="POST" action="/login" onsubmit="localStorage.setItem(\'remembered\', this.elements.code.value)"><label>One-time code<input name="code"></label><button type="submit">Sign in</button></form>') +
          '<output></output><script>document.querySelector("output").textContent = "Remembered " + (localStorage.getItem("remembered") || "none")</script>',
      );
    }),
  );
  const origins: string[] = [];
  for (const server of servers) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = z.object({ port: z.number() }).parse(server.address());
    origins.push(`http://127.0.0.1:${address.port}`);
  }
  return {
    origins,
    async close() {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        ),
      );
    },
  };
}

// Three identities, each launching four hosts and their profiles: about 17 seconds.
test(
  "managed default identities retain local code logins across tasks and host restarts",
  { timeout: 60_000 },
  async (t) => {
    const s = await setup();
    const site = await createCodeLoginFixture();
    const identities: BrowserIdentity[] = ["owner", "agent", "temporary"];
    const assertLogin = (result: BrowserResult, identity?: BrowserIdentity) => {
      assert.equal(result.status, "succeeded", result.message);
      assert.equal(result.observation?.title, identity ? "Code account" : "Code sign in");
      assert.match(
        result.observation?.text ?? "",
        new RegExp(`Remembered ${identity ? identity + "-code" : "none"}`),
      );
      if (identity)
        assert.match(result.observation?.text ?? "", new RegExp(`Signed in as ${identity}-code`));
    };
    try {
      for (const identity of identities) {
        await t.test(identity, async () => {
          const first = await s.host();
          const input = { identity, url: site.origins[0]! + "/documents", newTab: true };
          try {
            const a = first.module.bind(`${identity}-first`, [identity]);
            const opened = await a.execute("browser_open", input);
            assertLogin(opened);
            const ref = (name: string) => {
              const element = opened.observation?.elements.find((item) => item.name === name);
              assert.ok(element, `Missing ${name}`);
              return element.ref;
            };
            assertLogin(
              await a.execute("browser_batch", {
                tab: opened.tab!,
                actions: [
                  { type: "fill", target: ref("One-time code"), text: `${identity}-code` },
                  { type: "click", target: ref("Sign in") },
                ],
              }),
              identity,
            );
            assert.deepEqual(
              (await a.execute("browser_accounts", { tab: opened.tab! })).accounts,
              [],
            );
            assertLogin(
              await a.execute("browser_open", { ...input, url: site.origins[1]! + "/documents" }),
            );
            await first.module.finish(`${identity}-first`);

            const b = first.module.bind(`${identity}-next`, [identity]);
            const expected = identity === "temporary" ? undefined : identity;
            assertLogin(await b.execute("browser_open", input), expected);
            const contender = first.module.bind(`${identity}-contender`, [identity]);
            const contention = await contender.execute("browser_open", input);
            if (identity === "temporary") assertLogin(contention);
            else assert.equal(contention.status, "failed");
            const competing = await s.host();
            try {
              const d = competing.module.bind(`${identity}-other-host`, [identity]);
              const otherHost = await d.execute("browser_open", input);
              if (identity === "temporary") assertLogin(otherHost);
              else assert.equal(otherHost.status, "failed");
              await first.module.finish(`${identity}-next`);
              assertLogin(await contender.execute("browser_open", input), expected);
              await first.module.finish(`${identity}-contender`);
              assertLogin(await d.execute("browser_open", input), expected);
            } finally {
              await competing.close();
            }
            await first.close();

            const restarted = await s.host();
            try {
              const c = restarted.module.bind(`${identity}-restarted`, [identity]);
              assertLogin(await c.execute("browser_open", input), expected);
              assertLogin(
                await c.execute("browser_open", { ...input, url: site.origins[1]! + "/documents" }),
              );
            } finally {
              await restarted.close();
            }
          } finally {
            await first.close();
          }
        });
      }
    } finally {
      await s.close();
      await site.close();
    }
  },
);

test("managed account launch preserves unmarked and malformed profile locks and recovers after a failed acquisition", async () => {
  const s = await setup();
  try {
    const host = await s.host();
    const open = async () =>
      host.module.bind(crypto.randomUUID(), ["owner"]).execute("browser_open", {
        identity: "owner",
        account: "work-account",
        url: s.fixture.origin,
      });
    const first = await open();
    assert.equal(first.status, "succeeded");
    await host.close();
    const profile = join(
      s.directory,
      "accounts",
      (await readdir(join(s.directory, "accounts")))[0]!,
    );
    const singleton = join(profile, "SingletonLock");
    const lock = join(profile, ".quiet-profile.lock");
    await rm(lock);
    await symlink("unmanaged-host-123", singleton);
    const next = await s.host();
    const attempt = () =>
      next.module.bind(crypto.randomUUID(), ["owner"]).execute("browser_open", {
        identity: "owner",
        account: "work-account",
        url: s.fixture.origin,
      });
    assert.equal((await attempt()).status, "failed");
    assert.equal(await readlink(singleton), "unmanaged-host-123");
    await rm(singleton);
    await rm(lock);
    const unrelated = join(s.directory, "unrelated");
    await writeFile(unrelated, "Preserve this file");
    await symlink(unrelated, lock);
    assert.equal((await attempt()).status, "failed");
    assert.equal(await readFile(unrelated, "utf8"), "Preserve this file");
    await rm(lock);
    await writeFile(singleton, "Not a Chromium symlink");
    assert.equal((await attempt()).status, "failed");
    assert.equal(await readFile(singleton, "utf8"), "Not a Chromium symlink");
    await rm(singleton);
    assert.equal((await attempt()).status, "succeeded");
  } finally {
    await s.close();
  }
});

// Starting a service removes what an earlier one left in the artifact directory, since tasks that
// owned those files died with it.
test(
  "createManagedBrowser empties the artifact directory of files a stopped service left",
  {
    timeout: 15_000,
  },
  async () => {
    const s = await setup();
    try {
      const artifacts = join(s.directory, "artifacts");
      await mkdir(join(artifacts, "nested"), { recursive: true });
      await writeFile(join(artifacts, "stale-download"), "old");
      await writeFile(join(artifacts, "nested", "stale-recording"), "old");
      await s.host();
      assert.deepEqual(await readdir(artifacts), []);
      await s.host();
      assert.deepEqual(await readdir(artifacts), []);
    } finally {
      await s.close();
    }
  },
);

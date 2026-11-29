/** Isolated headless stock Chrome + extension and a foreground Browse relay, all stopped by PID. */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { z } from "zod";
import { BROWSE_BINARY, BROWSE_SOURCE } from "../../arms/browse/setup";
import type { ArmRun } from "./arm";
import { BrowseMcp } from "./browse-mcp";

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No Browse relay port allocated.");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function stop(child: ChildProcess) {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
  await exited;
  clearTimeout(timer);
}

async function until(check: () => Promise<boolean>, signal: AbortSignal, what: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(
    `Browse ${what} did not become ready; see browse.log. Headed fallback is disabled.`,
  );
}

export async function startBrowse(run: ArmRun, surface: "execute" | "plain", signal: AbortSignal) {
  if (!run.chromium.headless) throw new Error("Browse benchmark arms require headless Chromium.");
  const home = join(run.directory, "browse");
  const extension = join(home, "extension");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await cp(join(BROWSE_SOURCE, "dist"), extension, { recursive: true });
  const port = await unusedPort();
  // Browse's own browser-scene.ts patches the default port in a private extension copy. Bundled
  // pairing supports arbitrary ports; the nine-port restriction applies only to welcome links.
  for (const entry of await readdir(extension, { recursive: true })) {
    const path = join(extension, String(entry));
    if (/\.(js|json)$/.test(path))
      await writeFile(path, (await readFile(path, "utf8")).replaceAll("19988", String(port)));
  }
  // Browse 2bf64f3's pairing.rs / browser-pairing.ts (MIT): one-time Crockford code, only its
  // PBKDF2 key in the relay, the code in the unpacked extension, redeemed during ECDH pairing.
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const code = [...randomBytes(8)].map((byte) => alphabet[byte & 31]).join("");
  const key = pbkdf2Sync(code, "opencode-browser-pairing-v3|code", 100_000, 32, "sha256").toString(
    "hex",
  );
  await writeFile(
    join(home, "pairing-codes.json"),
    JSON.stringify({ codes: [{ key, expiresAt: Date.now() + 600_000 }], failures: 0 }),
    { mode: 0o600 },
  );
  await writeFile(join(extension, "relay-pairing.json"), JSON.stringify({ code, port }), {
    mode: 0o600,
  });
  const env = {
    PATH: process.env.PATH,
    HOME: run.directory,
    TMPDIR: run.directory,
    LANG: "en_US.UTF-8",
    OPENCODE_BROWSER_HOME: home,
    OPENCODE_BROWSER_PORT: String(port),
    OPENCODE_BROWSER_TOOLS: surface,
    OPENCODE_BROWSER_UPDATE_CHECK: "0",
    OPENCODE_BROWSER_AUTO_UPDATE: "off",
    OPENCODE_BROWSER_HUMAN_INPUT: "on",
    OPENCODE_BROWSER_FIREFOX_DISCOVERY: "0",
    OPENCODE_BROWSER_AGENT_WINDOW: "current",
    DO_NOT_TRACK: "1",
  };
  const log = createWriteStream(join(run.traceDirectory, "browse.log"), { mode: 0o600 });
  const children: ChildProcess[] = [];
  const launch = (file: string, args: string[]) => {
    const child = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    child.stdout?.pipe(log, { end: false });
    child.stderr?.pipe(log, { end: false });
    child.on("error", (error) => log.write(`${error}\n`));
    return child;
  };
  let mcp: BrowseMcp | undefined;
  const close = async () => {
    mcp?.close();
    await Promise.all([...children, ...(mcp ? [mcp.child] : [])].map(stop));
    await new Promise<void>((resolve) => log.end(resolve));
  };
  const base = `http://127.0.0.1:${port}`;
  let authorization = "";
  const status = async () => {
    const response = await fetch(`${base}/extension/status`, {
      headers: { authorization },
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    });
    if (!response.ok) throw new Error(`Browse status: HTTP ${response.status}`);
    return z
      .object({
        connected: z.boolean(),
        targets: z
          .array(
            z
              .object({
                tab: z.number(),
                id: z.string().optional(),
                targetId: z.string(),
                url: z.string(),
                handoff: z.unknown().optional(),
              })
              .loose(),
          )
          .optional(),
      })
      .loose()
      .parse(await response.json());
  };
  try {
    launch(BROWSE_BINARY, ["serve"]);
    await until(
      () =>
        fetch(`${base}/version`, { signal: AbortSignal.timeout(1_000) }).then(
          (r) => r.ok,
          () => false,
        ),
      signal,
      "relay",
    );
    authorization = `Bearer ${(await readFile(join(home, "relay-token"), "utf8")).trim()}`;
    launch(run.chromium.executablePath, [
      "--headless=new",
      "--use-mock-keychain",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${join(run.directory, "profile")}`,
      // The pinned Chrome's toolbar and extension-debugger banner use 143 px. Match Quiet's
      // 1280x720 CSS viewport, checked through the page in browse.test.ts.
      "--window-size=1280,863",
      "--force-device-scale-factor=1",
      "--lang=en-US",
      "--accept-lang=en-US,en",
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "about:blank",
    ]);
    await until(
      () =>
        status().then(
          (s) => s.connected,
          () => false,
        ),
      signal,
      "headless extension pairing",
    );
    mcp = new BrowseMcp(BROWSE_BINARY, env, log);
    return { mcp, status, close, port };
  } catch (error) {
    await close();
    throw error;
  }
}

import { createEvalModelBudget } from "./model-budget/generation";
/**
 * Starts and stops an isolated eval installation, run from source, with its spans recorded.
 *
 *   mise run eval:tone:up -- [--state=~/.quiet-tone-eval] [--source=<checkout>]
 *   mise run eval:tone:down -- [--state=~/.quiet-tone-eval]
 *
 * `up` stops whatever of the installation still runs, refreshes its credentials from the owner's
 * instance (read-only; the Codex sign-in is copied without its refresh token, so the installation
 * can never rotate the owner's), starts a trace sink (`trace-sink.ts`) and `serve --state` from
 * `--source`, by default this checkout, and waits until it serves. Run it again after every code
 * change: the installation runs the code it started with.
 *
 * `down` stops the installation's collectors, its `serve` process, anything else still running
 * from its state directory, its sandboxes and its trace sink. It never touches another
 * installation, and refuses the owner's own. Recorded spans, runs and logs stay.
 *
 * Free: neither calls a model.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveStateDirectory } from "@quietlabs/dev-session";
import { installationLabel, SANDBOX_KINDS, sandboxName } from "@quietlabs/socket-paths";
import { fileMasterKey, keychainMasterKey, Vault } from "@quietlabs/vault";
import { z } from "zod";
import { readOwnerCodexOAuth, readStoredOwnerSecret } from "./owner-key";
import { sinkRecord, sinkRecordFile } from "./trace-sink";

export const DEFAULT_STATE = join(homedir(), ".quiet-eval");

/** Optional search and extraction keys copied into the isolated installation when available. */
export const INTEGRATION_KEYS = [
  "integration-key:exa",
  "integration-key:brave-search",
  "integration-key:firecrawl",
] as const;

/** A copied Codex access token must outlast a run; a long one takes about 40 minutes. */
export const MIN_CODEX_ACCESS_MINUTES = 60;

const codexOAuth = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  expires: z.number(),
  accountId: z.string().min(1),
});

/**
 * The owner's Codex sign-in as the installation may hold it: the access token alone, with a
 * placeholder refresh token that no provider accepts, so a refresh fails instead of rotating
 * the owner's sign-in.
 */
export function codexAccessCopy(ownerSignIn: string, now: number) {
  const oauth = codexOAuth.parse(JSON.parse(ownerSignIn));
  const minutes = Math.floor((oauth.expires - now) / 60_000);
  if (minutes < MIN_CODEX_ACCESS_MINUTES)
    throw new Error(
      `The owner's Codex access token expires in ${minutes} minutes; open Quiet to refresh it, then run up again.`,
    );
  return {
    value: JSON.stringify({
      access: oauth.access,
      refresh: "eval-no-refresh",
      expires: oauth.expires,
      accountId: oauth.accountId,
    }),
    minutes,
  };
}

export type ProcessEntry = { pid: number; ppid: number; command: string };

/** `ps` joins argv into a command string; recover its quoted arguments before matching. */
function processArgv(command: string) {
  const argv: string[] = [];
  let value = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      value += char;
      escaped = false;
    } else if (char === "\\" && quote !== "'") escaped = true;
    else if (quote) {
      if (char === quote) quote = undefined;
      else value += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (/\s/u.test(char)) {
      if (value) argv.push(value);
      value = "";
    } else value += char;
  }
  if (escaped) value += "\\";
  if (value) argv.push(value);
  return argv;
}

function stateArgument(argv: readonly string[]) {
  const index = argv.indexOf("--state");
  if (index >= 0) return argv[index + 1];
  return argv.find((arg) => arg.startsWith("--state="))?.slice("--state=".length);
}

function isBunProcess(argv: readonly string[]) {
  return /(?:^|\/)bun(?:-debug)?$/u.test(argv[0] ?? "");
}

function isTraceSink(argv: readonly string[], state: string) {
  return (
    isBunProcess(argv) &&
    argv.some((arg) => /(?:^|\/)trace-sink\.ts$/u.test(arg)) &&
    argv.includes(state)
  );
}

function isInstallationCommand(argv: readonly string[], state: string) {
  if (!isBunProcess(argv) || stateArgument(argv) !== state) return false;
  return argv.some((arg) => /(?:^|\/)(?:apps|packages|tools)\//u.test(arg));
}

/**
 * Quiet Bun processes explicitly given this installation's state. The caller and its ancestors
 * are excluded even if their command lines contain the state path.
 */
export function installationProcesses(
  processes: readonly ProcessEntry[],
  state: string,
  self: number,
) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const protectedPids = new Set<number>([self]);
  for (
    let current = byPid.get(self);
    current && current.ppid > 1;
    current = byPid.get(current.ppid)
  )
    protectedPids.add(current.ppid);
  const candidates = processes.filter((entry) => {
    if (protectedPids.has(entry.pid)) return false;
    const argv = processArgv(entry.command);
    return isInstallationCommand(argv, state) || isTraceSink(argv, state);
  });
  const serve = candidates.filter((entry) => {
    const argv = processArgv(entry.command);
    return (
      argv.some((arg) => /(?:^|\/)apps\/local-host\/src\/cli\.ts$/u.test(arg)) &&
      argv.includes("serve") &&
      stateArgument(argv) === state
    );
  });
  const collectors = candidates.filter((entry) => {
    const argv = processArgv(entry.command);
    return !isTraceSink(argv, state) && argv.some((arg) => /(?:^|\/)evals\//u.test(arg));
  });
  const rest = candidates.filter((entry) => !serve.includes(entry) && !collectors.includes(entry));
  return { serve, collectors, rest };
}

const installationConfig = z.object({
  instanceId: z.string().min(1),
  vault: z.object({ masterKey: z.enum(["keychain", "file"]) }),
});

function readConfig(state: string) {
  const path = join(state, "config.json");
  if (!existsSync(path))
    throw new Error(`${state} is not an installation: it has no config.json. Set one up first.`);
  return installationConfig.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** The eval installation's state directory, never the owner's. */
function evalState(state: string) {
  const root = resolve(state);
  if (root === resolve(resolveStateDirectory()))
    throw new Error(
      "Refusing to manage the owner's own installation. Name an eval state directory.",
    );
  return root;
}

async function listProcesses(): Promise<ProcessEntry[]> {
  const ps = Bun.spawn(["ps", "-axo", "pid=,ppid=,command="], { stdout: "pipe" });
  const text = await new Response(ps.stdout).text();
  await ps.exited;
  return text.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }] : [];
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
};

/** Sends SIGTERM, waits up to `graceMs` for the processes to exit, then kills what is left. */
async function stopProcesses(entries: readonly ProcessEntry[], graceMs: number) {
  for (const entry of entries) signal(entry.pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (entries.some((entry) => alive(entry.pid)) && Date.now() < deadline) await Bun.sleep(500);
  const late = entries.filter((entry) => alive(entry.pid));
  for (const entry of late) signal(entry.pid, "SIGKILL");
  return late.length;
}

async function run(command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { ok: child.exitCode === 0, stdout };
}

/** The installation's sandbox containers that still exist, after deleting them. */
async function deleteSandboxes(label: string) {
  const names = SANDBOX_KINDS.map((kind) => sandboxName(label, kind));
  if (process.platform === "darwin") {
    for (const name of names) await run(["container", "delete", "--force", name]);
    const listed = await run(["container", "list", "--all", "--format", "json"]);
    const ids = listed.ok
      ? z
          .array(z.object({ configuration: z.object({ id: z.string() }) }))
          .parse(JSON.parse(listed.stdout || "[]"))
          .map((container) => container.configuration.id)
      : [];
    return names.filter((name) => ids.includes(name));
  }
  const engine = Bun.which("docker") ? "docker" : "podman";
  for (const name of names) await run([engine, "rm", "--force", name]);
  return [];
}

async function stopSink(state: string) {
  const path = sinkRecordFile(state);
  if (!existsSync(path)) return false;
  const { pid } = sinkRecord.parse(JSON.parse(readFileSync(path, "utf8")));
  const processes = await listProcesses();
  const safe = installationProcesses(processes, state, process.pid);
  const own = [...safe.serve, ...safe.collectors, ...safe.rest].find(
    (entry) => entry.pid === pid && isTraceSink(processArgv(entry.command), state),
  );
  if (own) await stopProcesses([own], 5_000);
  rmSync(path, { force: true });
  return Boolean(own);
}

export async function down(stateOption: string) {
  const state = evalState(stateOption);
  const label = installationLabel(readConfig(state).instanceId);
  const found = installationProcesses(await listProcesses(), state, process.pid);
  const collectors = await stopProcesses(found.collectors, 5_000);
  // The supervisor stops its services and sandboxes on SIGTERM; give it time to.
  const serve = await stopProcesses(found.serve, 90_000);
  // The sink records until serve has exported its last spans.
  const sink = await stopSink(state);
  const left = installationProcesses(await listProcesses(), state, process.pid).rest;
  await stopProcesses(left, 5_000);
  const sandboxes = await deleteSandboxes(label);
  console.log(
    [
      `Stopped ${found.collectors.length} collector(s), ${found.serve.length} serve process(es)${serve || collectors ? " (some had to be killed)" : ""}, ${left.length} leftover process(es)${sink ? " and the trace sink" : ""}.`,
      sandboxes.length
        ? `These sandboxes would not delete: ${sandboxes.join(", ")}.`
        : `No sandbox of ${label} is left.`,
    ].join("\n"),
  );
  if (sandboxes.length) process.exitCode = 1;
}

/** Writes the credentials a tone run needs into the stopped installation's vault. */
async function refreshCredentials(state: string, config: z.infer<typeof installationConfig>) {
  const masterKey =
    config.vault.masterKey === "keychain"
      ? keychainMasterKey({ service: "ai.quietlabs.quiet.vault", account: config.instanceId })
      : fileMasterKey(join(state, "vault.key"));
  const vault = await Vault.open({
    path: join(state, "personal-data", "vault.sqlite"),
    masterKey: await masterKey.load(),
  });
  try {
    const codex = codexAccessCopy((await readOwnerCodexOAuth()).secret.reveal(), Date.now());
    await vault.put("codex-oauth", codex.value);
    const copied = [`the Codex access token (valid ${codex.minutes} more minutes)`];
    for (const name of INTEGRATION_KEYS) {
      const owner = await readStoredOwnerSecret(name, name);
      if (!owner) continue;
      await vault.put(name, owner.secret.reveal());
      copied.push(name);
    }
    console.log(`Copied from the owner's instance: ${copied.join(", ")}.`);
  } finally {
    vault.close();
  }
}

/** Starts a detached process that outlives this one, writing to `log`. */
function detached(command: string[], options: { cwd: string; log: string; env?: object }) {
  const output = openSync(options.log, "a", 0o600);
  const child = spawn(command[0]!, command.slice(1), {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    detached: true,
    stdio: ["ignore", output, output],
  });
  child.unref();
  return child;
}

async function waitFor<T>(what: string, timeoutMs: number, check: () => T | undefined) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(500);
  }
}

export async function up(stateOption: string, sourceOption: string, modelBudget = false) {
  const state = evalState(stateOption);
  const source = resolve(sourceOption);
  if (!existsSync(join(source, "apps/local-host/src/cli.ts")))
    throw new Error(`${source} is not a checkout of this repository.`);
  const config = readConfig(state);
  const sourceRevision = sourceFingerprint(source);
  await down(state);
  await refreshCredentials(state, config);
  const logs = join(state, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  rmSync(sinkRecordFile(state), { force: true });
  detached([process.execPath, join(import.meta.dir, "trace-sink.ts"), state], {
    cwd: source,
    log: join(logs, "trace-sink.log"),
  });
  const { port } = await waitFor("the trace sink", 30_000, () =>
    existsSync(sinkRecordFile(state))
      ? sinkRecord.parse(JSON.parse(readFileSync(sinkRecordFile(state), "utf8")))
      : undefined,
  );
  const serveLog = join(logs, "serve.log");
  rmSync(serveLog, { force: true });
  const generation = randomUUID();
  const budget = modelBudget
    ? createEvalModelBudget(state, { ...sourceRevision, generation })
    : undefined;
  const serve = detached(
    [process.execPath, "apps/local-host/src/cli.ts", "serve", "--state", state],
    {
      cwd: source,
      log: serveLog,
      env: {
        QUIET_LOCAL_TRACE_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
        QUIET_EVAL_GENERATION: generation,
        QUIET_EVAL_MODEL_BUDGET: budget ? JSON.stringify(budget) : "",
      },
    },
  );
  let exited = false;
  serve.once("exit", () => (exited = true));
  const ready = await waitFor("the installation to serve", 10 * 60_000, () => {
    const log = existsSync(serveLog) ? readFileSync(serveLog, "utf8") : "";
    const line = log.split("\n").find((entry) => entry.includes(" is running at "));
    if (line) return line;
    if (exited || /^error:/mu.test(log))
      throw new Error(`The installation did not start; see ${serveLog}.`);
    return undefined;
  });
  const verifiedRevision = sourceFingerprint(source);
  if (JSON.stringify(sourceRevision) !== JSON.stringify(verifiedRevision))
    throw new Error(
      "The source checkout changed while the eval installation was starting. Restart it from the unchanged checkout.",
    );
  const processInfo = Bun.spawnSync(["ps", "eww", "-p", String(serve.pid), "-o", "command="], {
    stdout: "pipe",
  });
  const processCommand = Buffer.from(processInfo.stdout).toString("utf8");
  if (!processCommand.includes(`QUIET_EVAL_GENERATION=${generation}`))
    throw new Error("The ready eval process does not carry its startup generation.");
  writeFileSync(
    join(state, "source.json"),
    JSON.stringify(
      {
        source,
        gitSha: sourceRevision.gitSha,
        dirtyDiffHash: sourceRevision.dirtyDiffHash,
        generation,
        ...(budget && { modelBudget: budget }),
        pid: serve.pid,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log(
    `${ready.trim()}\nRunning ${source}; spans go to ${join(state, "traces", "spans.jsonl")}. Run up again after a code change.`,
  );
}

/** The checkout's commit and a hash of its uncommitted changes, untracked files included. */
export function sourceFingerprint(source: string) {
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: source, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0)
      throw new Error(
        `Could not record source revision: ${Buffer.from(result.stderr).toString("utf8")}`,
      );
    return Buffer.from(result.stdout).toString("utf8").trim();
  };
  const hash = createHash("sha256")
    .update(git(["diff", "HEAD", "--binary"]))
    .update(git(["status", "--porcelain"]));
  for (const file of git(["ls-files", "--others", "--exclude-standard"])
    .split("\n")
    .filter(Boolean)
    .sort())
    hash.update(file).update(readFileSync(join(source, file)));
  return { gitSha: git(["rev-parse", "HEAD"]), dirtyDiffHash: hash.digest("hex") };
}

/**
 * The checkout's uncommitted changes as a patch: tracked changes against HEAD, then each untracked
 * file as an addition. With `sourceFingerprint`'s commit it says exactly what code ran.
 */
export function sourceDiff(source: string) {
  const run = (args: string[]) =>
    Buffer.from(Bun.spawnSync(["git", ...args], { cwd: source, stdout: "pipe" }).stdout).toString(
      "utf8",
    );
  const untracked = run(["ls-files", "--others", "--exclude-standard"])
    .split("\n")
    .filter(Boolean)
    .sort();
  return [
    run(["diff", "HEAD", "--binary"]),
    ...untracked.map((file) => run(["diff", "--no-index", "--binary", "/dev/null", file])),
  ].join("");
}

export async function main(args = process.argv.slice(2), defaultState = DEFAULT_STATE) {
  const [command, ...rest] = args;
  const { values } = parseArgs({
    args: rest,
    options: {
      state: { type: "string" },
      source: { type: "string" },
      "model-budget": { type: "boolean" },
    },
    strict: true,
  });
  const state = values.state ?? defaultState;
  if (command === "up") await up(state, values.source ?? process.cwd(), values["model-budget"]);
  else if (command === "down") await down(state);
  else throw new Error("Usage: installation.ts up|down [--state=<dir>] [--source=<checkout>]");
}

if (import.meta.main) await main();

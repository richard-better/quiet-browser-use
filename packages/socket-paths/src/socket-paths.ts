import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The longest Unix socket path both macOS (`sun_path` is 104 bytes) and Linux (108) accept, with
 * room for the terminating NUL.
 */
export const SOCKET_PATH_LIMIT = 103;

export const SANDBOX_KINDS = ["code", "web", "mail"] as const;
export type SandboxKind = (typeof SANDBOX_KINDS)[number];

/** What tells one installation's sandboxes from another's. */
export function installationLabel(instanceId: string) {
  return instanceId.slice(0, 8);
}

/** A sandbox's container name, as the engine and `quiet status` see it. */
export function sandboxName(installation: string, kind: SandboxKind) {
  return `quiet-${installation}-${kind}`;
}

/**
 * The sockets the binary's own services listen on: the three child services, the parent's owner
 * publisher, the supervisor's installation control and sandbox lifecycle sockets, and one egress
 * listener per sandbox.
 */
export const SERVICE_SOCKETS = [
  "runtime",
  "personal-data",
  "browser",
  "owner-publisher",
  "egress-code",
  "egress-web",
  "egress-mail",
  "installation",
  "lifecycle",
] as const;
export type ServiceSocket = (typeof SERVICE_SOCKETS)[number];

export type SocketHost = {
  platform?: NodeJS.Platform;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  /** Replaces the short base directory; for tests. */
  base?: string;
};

/** The host path of a sandbox's agent socket inside `directory`, the sandbox socket directory. */
export function sandboxSocketPath(directory: string, kind: SandboxKind) {
  return join(directory, kind, "agent.sock");
}

/**
 * Where an installation's sockets live: `<state>/run`, unless a socket path there would pass the
 * Unix limit, as it does under a long home directory; then `<base>/quiet-<uid>/<hash of the state
 * directory>`. One rule covers every socket, so the supervisor, the status command and session
 * drivers that find Runtime all agree. It depends only on the state directory and the host, so it
 * is the same at every start, and a sandbox created for another location is replaced by
 * `Sandboxes.ensure`, which compares the spec.
 */
export function socketDirectory(stateRoot: string, host: SocketHost = {}) {
  const inState = join(stateRoot, "run");
  if (fits(inState)) return inState;
  return join(userSocketDirectory(host), shortName(stateRoot));
}

/** The socket of one of the binary's services. */
export function serviceSocketPath(stateRoot: string, name: ServiceSocket, host: SocketHost = {}) {
  return join(socketDirectory(stateRoot, host), `${name}.sock`);
}

/** The directory holding the sandboxes' agent sockets, one subdirectory per sandbox. */
export function sandboxSocketDirectory(stateRoot: string, host: SocketHost = {}) {
  return join(socketDirectory(stateRoot, host), "sandboxes");
}

/**
 * Creates the socket directory private to this user, with the sandbox directory in it, and
 * returns it. A short directory sits in a shared parent, so it is checked: a directory of this
 * name that another user made, or a symbolic link, is refused rather than trusted. Service
 * sockets a previous run left behind are removed, as are the sockets in the state directory when
 * the installation has moved out of it. Sandbox sockets in use stay: sandboxes outlive the
 * supervisor.
 */
export function prepareSocketDirectory(stateRoot: string, host: SocketHost = {}) {
  const directory = socketDirectory(stateRoot, host);
  const inState = join(stateRoot, "run");
  if (directory === inState) {
    mkdirSync(join(directory, "sandboxes"), { recursive: true, mode: 0o700 });
  } else {
    if (!fits(directory))
      throw new Error(`Quiet sockets cannot fit the Unix socket path limit under ${directory}.`);
    const uid = hostUid(host);
    ownPrivateDirectory(userSocketDirectory(host), uid);
    ownPrivateDirectory(directory, uid);
    mkdirSync(join(directory, "sandboxes"), { recursive: true, mode: 0o700 });
    // Sockets of the layout this installation used before its path outgrew the limit.
    rmSync(join(inState, "sandboxes"), { recursive: true, force: true });
    for (const name of SERVICE_SOCKETS) rmSync(join(inState, `${name}.sock`), { force: true });
  }
  for (const name of SERVICE_SOCKETS) rmSync(join(directory, `${name}.sock`), { force: true });
  return directory;
}

function fits(directory: string) {
  const paths = [
    ...SERVICE_SOCKETS.map((name) => join(directory, `${name}.sock`)),
    ...SANDBOX_KINDS.map((kind) => sandboxSocketPath(join(directory, "sandboxes"), kind)),
  ];
  return paths.every((path) => Buffer.byteLength(path) <= SOCKET_PATH_LIMIT);
}

function hostUid(host: SocketHost) {
  const uid = host.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("Quiet needs a POSIX user to run its services.");
  return uid;
}

/**
 * A short, per-user directory that nothing clears. macOS empties `/tmp` of files unused for three
 * days, which would delete the sockets of a service that has run that long; `/Users/Shared`
 * stays. On Linux the runtime directory is tmpfs owned by the user, with `/tmp` as the fallback.
 */
function userSocketDirectory(host: SocketHost) {
  const platform = host.platform ?? process.platform;
  const env = host.env ?? process.env;
  const base =
    host.base ?? (platform === "darwin" ? "/Users/Shared" : env.XDG_RUNTIME_DIR || "/tmp");
  return join(base, `quiet-${hostUid(host)}`);
}

/** Names an installation by its state directory in 12 hex characters. */
function shortName(stateRoot: string) {
  return createHash("sha256").update(resolve(stateRoot)).digest("hex").slice(0, 12);
}

/** Creates `path` with mode 0700 unless it exists, and requires it to be this user's own directory. */
function ownPrivateDirectory(path: string, uid: number) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  // lstat, so a symbolic link another user planted is not followed.
  const stats = lstatSync(path);
  if (!stats.isDirectory() || stats.uid !== uid)
    throw new Error(`${path} is not a directory owned by this user; remove it and start again.`);
  if ((stats.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
}

/** Where an installation keeps everything it owns. */
export function defaultStateDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
) {
  // Named like the LaunchAgent, apart from Quiet.app's own Electron data under "Quiet".
  if (platform === "darwin")
    return join(homedir(), "Library", "Application Support", "ai.quietlabs.quiet");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quiet");
}

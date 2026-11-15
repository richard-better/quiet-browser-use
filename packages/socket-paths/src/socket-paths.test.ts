import { afterEach, expect, test } from "@quietlabs/development-support/settled-test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultStateDirectory,
  prepareSocketDirectory,
  SANDBOX_KINDS,
  sandboxSocketDirectory,
  sandboxSocketPath,
  SERVICE_SOCKETS,
  serviceSocketPath,
  SOCKET_PATH_LIMIT,
  socketDirectory,
} from "./socket-paths";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(parent = tmpdir()) {
  const directory = mkdtempSync(join(parent, "socket-paths-"));
  roots.push(directory);
  return directory;
}

/** A base directory whose own path is short, which the platform's temporary directory is not. */
const shortBase = () => temporary("/tmp");

/** A state directory under a home directory of `length` characters, as a long user name makes. */
function stateUnderHome(length: number) {
  const state = join(
    shortBase(),
    "h".repeat(length),
    "Library",
    "Application Support",
    "ai.quietlabs.quiet",
  );
  mkdirSync(join(state, "run"), { recursive: true });
  return state;
}

/** Every socket path an installation uses. */
function allSockets(state: string, host = {}) {
  return [
    ...SERVICE_SOCKETS.map((name) => serviceSocketPath(state, name, host)),
    ...SANDBOX_KINDS.map((kind) => sandboxSocketPath(sandboxSocketDirectory(state, host), kind)),
  ];
}

/** Listens on a Unix socket, which fails when the path passes the platform's limit. */
function listens(path: string) {
  return new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(path, () => server.close(() => resolve()));
  });
}

const uid = process.getuid?.() ?? 0;

test("a state directory whose socket paths fit keeps every socket there", () => {
  const state = join(shortBase(), "state");
  const host = { base: shortBase() };
  const directory = prepareSocketDirectory(state, host);
  expect(directory).toBe(join(state, "run"));
  expect(statSync(join(directory, "sandboxes")).mode & 0o777).toBe(0o700);
  expect(serviceSocketPath(state, "runtime", host)).toBe(join(state, "run", "runtime.sock"));
  expect(sandboxSocketPath(sandboxSocketDirectory(state, host), "code")).toBe(
    join(state, "run", "sandboxes", "code", "agent.sock"),
  );
});

test("under a 200-character home directory every socket is short and can be listened on", async () => {
  const state = stateUnderHome(200);
  const host = { base: shortBase() };
  expect(
    Math.max(
      ...SERVICE_SOCKETS.map((name) => Buffer.byteLength(join(state, "run", `${name}.sock`))),
    ),
  ).toBeGreaterThan(SOCKET_PATH_LIMIT);

  const directory = prepareSocketDirectory(state, host);

  expect(directory.startsWith(join(host.base, `quiet-${uid}`))).toBe(true);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(join(directory, "..")).mode & 0o777).toBe(0o700);
  const sockets = allSockets(state, host);
  expect(sockets).toHaveLength(SERVICE_SOCKETS.length + SANDBOX_KINDS.length);
  for (const path of sockets) {
    expect(Buffer.byteLength(path)).toBeLessThanOrEqual(SOCKET_PATH_LIMIT);
    expect(path.startsWith(directory)).toBe(true);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    await listens(path);
  }
});

test("the socket directory is the same at every start and differs per installation", () => {
  const first = stateUnderHome(200);
  const second = stateUnderHome(201);
  const base = shortBase();
  expect(socketDirectory(first, { base })).toBe(socketDirectory(first, { base }));
  expect(prepareSocketDirectory(first, { base })).toBe(prepareSocketDirectory(first, { base }));
  expect(socketDirectory(first, { base })).not.toBe(socketDirectory(second, { base }));
});

test("one socket that does not fit moves every socket", () => {
  const base = shortBase();
  // `sandboxes/code/agent.sock` is the longest socket: `<state>/run/` plus 25 bytes.
  const fits = `/${"s".repeat(SOCKET_PATH_LIMIT - "/run/sandboxes/code/agent.sock".length - 1)}`;
  const tooLong = `${fits}s`;
  expect(socketDirectory(fits, { base })).toBe(join(fits, "run"));
  // The service sockets would still fit under the longer name.
  expect(Buffer.byteLength(join(tooLong, "run", "owner-publisher.sock"))).toBeLessThanOrEqual(
    SOCKET_PATH_LIMIT,
  );
  for (const path of allSockets(tooLong, { base })) expect(path).toStartWith(base);
});

test("sockets an installation left in its state directory are removed when it moves out", () => {
  const state = stateUnderHome(200);
  const run = join(state, "run");
  mkdirSync(join(run, "sandboxes", "code"), { recursive: true });
  writeFileSync(join(run, "sandboxes", "code", "agent.sock"), "");
  for (const name of SERVICE_SOCKETS) writeFileSync(join(run, `${name}.sock`), "");
  writeFileSync(join(run, "runtime.pid"), "1");

  prepareSocketDirectory(state, { base: shortBase() });

  expect(existsSync(join(run, "sandboxes"))).toBe(false);
  for (const name of SERVICE_SOCKETS) expect(existsSync(join(run, `${name}.sock`))).toBe(false);
  // Only sockets go: the pid files of the children stay.
  expect(existsSync(join(run, "runtime.pid"))).toBe(true);
});

test("service sockets a previous run left are removed, sandbox sockets in use stay", () => {
  const state = stateUnderHome(200);
  const host = { base: shortBase() };
  const directory = prepareSocketDirectory(state, host);
  const agent = sandboxSocketPath(sandboxSocketDirectory(state, host), "code");
  mkdirSync(join(agent, ".."), { recursive: true });
  writeFileSync(agent, "");
  writeFileSync(serviceSocketPath(state, "runtime", host), "");

  expect(prepareSocketDirectory(state, host)).toBe(directory);

  expect(existsSync(serviceSocketPath(state, "runtime", host))).toBe(false);
  expect(existsSync(agent)).toBe(true);
});

test("a loose directory of this user's is made private", () => {
  const state = stateUnderHome(200);
  const base = shortBase();
  mkdirSync(join(base, `quiet-${uid}`), { mode: 0o755 });

  prepareSocketDirectory(state, { base });

  expect(statSync(join(base, `quiet-${uid}`)).mode & 0o777).toBe(0o700);
});

test("a directory another user owns, or a link in its place, is refused", () => {
  const state = stateUnderHome(200);

  const owned = shortBase();
  mkdirSync(join(owned, `quiet-${uid}`), { mode: 0o700 });
  expect(() => prepareSocketDirectory(state, { base: owned, uid: uid + 1 })).toThrow(
    "not a directory owned by this user",
  );
  // Pointing the user's name at someone else's directory.
  const linked = shortBase();
  symlinkSync(temporary(), join(linked, `quiet-${uid}`));
  expect(() => prepareSocketDirectory(state, { base: linked })).toThrow(
    "not a directory owned by this user",
  );
});

test("macOS uses a base that the system does not clear, Linux the runtime directory", () => {
  const state = stateUnderHome(200);
  expect(socketDirectory(state, { platform: "darwin", uid: 501 })).toStartWith(
    "/Users/Shared/quiet-501/",
  );
  expect(
    socketDirectory(state, {
      platform: "linux",
      uid: 1000,
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    }),
  ).toStartWith("/run/user/1000/quiet-1000/");
  expect(socketDirectory(state, { platform: "linux", uid: 1000, env: {} })).toStartWith(
    "/tmp/quiet-1000/",
  );
});

test("keeps state where each platform expects it", () => {
  expect(defaultStateDirectory("darwin")).toEndWith(
    "/Library/Application Support/ai.quietlabs.quiet",
  );
  expect(defaultStateDirectory("linux", { XDG_STATE_HOME: "/state" })).toBe("/state/quiet");
  expect(defaultStateDirectory("linux", {})).toEndWith("/.local/state/quiet");
});

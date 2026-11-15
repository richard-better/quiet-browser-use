import { afterEach, expect, test } from "@quietlabs/development-support/settled-test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readInstallation, resolveStateDirectory } from "./installation";
import { socketTransport } from "./transport";
import {
  defaultStateDirectory,
  prepareSocketDirectory,
  serviceSocketPath,
  type SocketHost,
} from "@quietlabs/socket-paths";
import { SOCKET_PATH_LIMIT } from "@quietlabs/socket-paths/testing";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const token = "runtime-token-".padEnd(40, "x");
const datasetEpoch = "11111111-2222-4333-8444-555555555555";

/** A short temporary directory: the platform's own is too long for an installation's sockets. */
function shortDirectory() {
  const directory = mkdtempSync(join("/tmp", "dev-session-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function installation(options: { socket: boolean; config?: unknown; home?: string }) {
  const root = join(shortDirectory(), options.home ?? "", "state");
  mkdirSync(root, { recursive: true });
  const host: SocketHost = { base: join(shortDirectory(), "shared") };
  if (options.config !== undefined)
    writeFileSync(join(root, "config.json"), JSON.stringify(options.config));
  prepareSocketDirectory(root, host);
  if (options.socket) {
    const server = Bun.serve({
      unix: serviceSocketPath(root, "runtime", host),
      fetch(request) {
        return Response.json({
          authorization: request.headers.get("authorization"),
          epoch: request.headers.get("x-quiet-dataset-epoch"),
          path: new URL(request.url).pathname,
        });
      },
    });
    cleanups.push(() => server.stop(true));
  }
  return { root, host };
}

test("the state directory follows the flag, then QUIET_STATE_DIRECTORY, then the platform", () => {
  expect(resolveStateDirectory("/flag", { QUIET_STATE_DIRECTORY: "/env" })).toBe("/flag");
  expect(resolveStateDirectory(undefined, { QUIET_STATE_DIRECTORY: "/env" })).toBe("/env");
  expect(resolveStateDirectory(undefined, {})).toBe(defaultStateDirectory());
  expect(defaultStateDirectory("darwin", {})).toMatch(
    /Library\/Application Support\/ai\.quietlabs\.quiet$/u,
  );
  expect(defaultStateDirectory("linux", { XDG_STATE_HOME: "/state" })).toBe("/state/quiet");
});

test("an installation supplies its socket, runtime token and dataset epoch", async () => {
  const { root, host } = installation({
    socket: true,
    config: { datasetEpoch, tokens: { runtime: token } },
  });
  const found = await readInstallation(root, host);
  expect(found).toEqual({
    root,
    socket: join(root, "run", "runtime.sock"),
    token,
    datasetEpoch,
  });
});

test("an installation under a 200-character home directory is found at its short socket", async () => {
  const { root, host } = installation({
    socket: true,
    home: "h".repeat(200),
    config: { datasetEpoch, tokens: { runtime: token } },
  });
  const found = await readInstallation(root, host);
  expect(found.socket).not.toBe(join(root, "run", "runtime.sock"));
  expect(found.socket).toBe(serviceSocketPath(root, "runtime", host));
  expect(Buffer.byteLength(found.socket)).toBeLessThanOrEqual(SOCKET_PATH_LIMIT);
  const transport = socketTransport(found.socket, found.token, found.datasetEpoch);
  cleanups.push(() => transport.close());
  const response = await transport.send({ method: "GET", path: "/v1/durable/conversations" });
  expect(response.status).toBe(200);
});

test("reading an installation never echoes its token in the error", async () => {
  const { root, host } = installation({
    socket: true,
    config: { datasetEpoch, tokens: { runtime: "short" } },
  });
  const error = await readInstallation(root, host).catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain("short");
  expect(String(error)).toContain("No readable Quiet installation");
});

test("a missing socket says the installation is not running", async () => {
  const { root, host } = installation({
    socket: false,
    config: { datasetEpoch, tokens: { runtime: token } },
  });
  await expect(readInstallation(root, host)).rejects.toThrow("is not running");
});

test("the socket transport sends the runtime token and dataset epoch to the socket", async () => {
  const { root, host } = installation({
    socket: true,
    config: { datasetEpoch, tokens: { runtime: token } },
  });
  const found = await readInstallation(root, host);
  const transport = socketTransport(found.socket, found.token, found.datasetEpoch);
  cleanups.push(() => transport.close());
  const response = await transport.send({ method: "GET", path: "/v1/durable/conversations" });
  expect(response.status).toBe(200);
  expect(JSON.parse(new TextDecoder().decode(response.body))).toEqual({
    authorization: `Bearer ${token}`,
    epoch: datasetEpoch,
    path: "/v1/durable/conversations",
  });
});

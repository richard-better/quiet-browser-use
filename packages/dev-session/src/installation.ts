import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultStateDirectory, serviceSocketPath, type SocketHost } from "@quietlabs/socket-paths";
import { z } from "zod";

/** The flag wins, then QUIET_STATE_DIRECTORY, then the platform default. */
export function resolveStateDirectory(flag?: string, env: NodeJS.ProcessEnv = process.env) {
  return flag || env.QUIET_STATE_DIRECTORY || defaultStateDirectory();
}

/** The part of an installation's config.json that a session driver needs. */
const configSchema = z.object({
  datasetEpoch: z.uuid(),
  tokens: z.object({ runtime: z.string().min(32) }),
});

/** A running installation's Runtime, reached through its socket with its runtime token. */
type Installation = {
  root: string;
  socket: string;
  /** Bearer token for Runtime. Never print it. */
  token: string;
  datasetEpoch: string;
};

/** Reads the installation at `root`. Errors never include the token. */
export async function readInstallation(root: string, host: SocketHost = {}): Promise<Installation> {
  let config: z.infer<typeof configSchema>;
  try {
    config = configSchema.parse(JSON.parse(await readFile(join(root, "config.json"), "utf8")));
  } catch (cause) {
    throw new Error(
      `No readable Quiet installation at ${root}. Pass --state or set QUIET_STATE_DIRECTORY.`,
      { cause },
    );
  }
  const socket = serviceSocketPath(root, "runtime", host);
  if (!existsSync(socket))
    throw new Error(`Quiet Runtime is not running for ${root}. Start the installation first.`);
  return { root, socket, token: config.tokens.runtime, datasetEpoch: config.datasetEpoch };
}

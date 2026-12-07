/**
 * The competing agents, each run by its driver script beside its pinned install under
 * `evals/arms/`: browser-use (Python, installed with uv) and browser-use-pi (npm).
 */
import { access, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Arm, ArmResult } from "./arm";
import { runDriver } from "./child";

const ARMS_DIRECTORY = fileURLToPath(new URL("../../arms/", import.meta.url));
const SETUP = "Run `mise run bench:setup` to install the competitors as pinned.";

/** The version pinned in a manifest, read the same way for both installs. */
async function installed(path: string, read: (text: string) => string | undefined) {
  try {
    await access(path);
    const version = read(await readFile(path, "utf8"));
    if (version) return version;
  } catch {
    // Reported below with the setup command.
  }
  throw new Error(`${path} is missing or unreadable. ${SETUP}`);
}

/**
 * How a competitor stopped, from its own status: browser-use's completed, max_steps, timeout,
 * error and cancelled; browser-use-pi's also cost_limit, context_limit and incomplete; and the
 * driver's `crashed` when the agent threw.
 */
function failureOf(status: string): ArmResult["failure"] {
  if (status === "completed") return undefined;
  if (status === "max_steps") return "step-limit";
  if (status === "timeout") return "timeout";
  if (status === "crashed") return "agent-crash";
  return "agent-error";
}

const browserUseDirectory = `${ARMS_DIRECTORY}browser-use/`;
const PINNED_BROWSER_USE = "1.0.9";

/**
 * browser-use in one of its modes: `default`, or `ultrafast`, which adds its accessibility-tree
 * helpers and is the mode its own fast models run in. Off those models it runs `default` unless
 * asked, so the `browser-use` arm is `default`.
 */
function browserUseArmIn(mode: "default" | "ultrafast"): Arm {
  return {
    name: mode === "default" ? "browser-use" : "browser-use-ultrafast",
    async version() {
      await this.check();
      return `browser-use ${PINNED_BROWSER_USE}${mode === "default" ? "" : ` mode=${mode}`}`;
    },
    async check() {
      const metadata = `${browserUseDirectory}.venv/lib/python3.12/site-packages/browser_use-${PINNED_BROWSER_USE}.dist-info/METADATA`;
      const version = await installed(metadata, (text) => /^Version: (.+)$/m.exec(text)?.[1]);
      if (version !== PINNED_BROWSER_USE)
        throw new Error(`browser-use ${version} is installed, not ${PINNED_BROWSER_USE}. ${SETUP}`);
    },
    async run(run) {
      return await runDriver(
        run,
        {
          executable: `${browserUseDirectory}.venv/bin/python`,
          args: ["-I", `${browserUseDirectory}run_agent.py`, `--mode=${mode}`],
        },
        failureOf,
      );
    },
  };
}

export const browserUseArm = browserUseArmIn("default");
export const browserUseUltrafastArm = browserUseArmIn("ultrafast");

const piDirectory = `${ARMS_DIRECTORY}browser-use-pi/`;
const PINNED_PI = "0.1.0";

export const browserUsePiArm: Arm = {
  name: "browser-use-pi",
  async version() {
    await this.check();
    return `@browser_use/pi ${PINNED_PI}, node ${await nodeVersion()}`;
  },
  async check() {
    const version = await installed(
      `${piDirectory}node_modules/@browser_use/pi/package.json`,
      (text) => z.object({ version: z.string() }).parse(JSON.parse(text)).version,
    );
    if (version !== PINNED_PI)
      throw new Error(`@browser_use/pi ${version} is installed, not ${PINNED_PI}. ${SETUP}`);
  },
  async run(run) {
    return await runDriver(
      run,
      { executable: "node", args: [`${piDirectory}run-agent.mjs`] },
      failureOf,
    );
  },
};

async function nodeVersion() {
  const child = Bun.spawn(["node", "--version"], { stdout: "pipe" });
  return (await new Response(child.stdout).text()).trim();
}

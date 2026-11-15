/**
 * Runs a competitor's agent as its own process: a scrubbed environment (no credentials, its own
 * home and temporary directory, telemetry and update checks off), its output in the run's trace,
 * and a hard stop of its whole process group, by PID, a little after its own time limit or as soon
 * as the batch is told to stop.
 */
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { signalProcessGroup } from "@quietlabs/development-support/process-group";
import type { ArmResult, ArmRun } from "./arm";

/** How long past the agent's own time limit the runner waits before stopping it. */
const GRACE_MS = 60_000;

/** What an arm's driver script writes to `result.json`. */
export const driverResult = z.object({
  final: z.string(),
  status: z.string(),
  steps: z.number().optional(),
  error: z.string().nullish(),
  /** What went wrong after the result was in, such as the agent failing to close. */
  warnings: z.array(z.string()).optional(),
});

/**
 * Stops whatever a run left behind, by PID: every process whose command line names the run's own
 * directory, which holds its browser profile. browser-use starts Chrome in a session of its own,
 * out of reach of the driver's process group.
 */
export function stopLeftovers(directory: string) {
  // Every process on a busy machine, with full command lines, runs to several megabytes.
  const listing = execFileSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const stopped: number[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    const pid = Number(match?.[1]);
    if (!match || pid === process.pid || !match[2]!.includes(directory)) continue;
    try {
      process.kill(pid, "SIGKILL");
      stopped.push(pid);
    } catch {
      // Already gone.
    }
  }
  return stopped;
}

export async function runDriver(
  run: ArmRun,
  command: { executable: string; args: string[]; env?: Record<string, string> },
  failureOf: (status: string) => ArmResult["failure"],
): Promise<ArmResult> {
  const home = join(run.directory, "home");
  const temporary = join(run.directory, "tmp");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const configPath = join(run.traceDirectory, "driver-config.json");
  const resultPath = join(run.traceDirectory, "result.json");
  await writeFile(
    configPath,
    JSON.stringify(
      {
        task: run.task,
        model: run.model,
        reasoningEffort: run.reasoningEffort,
        maxSteps: run.maxSteps,
        timeoutMs: run.timeoutMs,
        endpoint: run.endpoint,
        chromium: run.chromium,
        workspace: join(run.traceDirectory, "workspace"),
        traceDirectory: run.traceDirectory,
        resultPath,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const log = createWriteStream(join(run.traceDirectory, "agent.log"), { mode: 0o600 });
  const child = spawn(command.executable, [...command.args, configPath], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: temporary,
      LANG: "en_US.UTF-8",
      ANONYMIZED_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
      BROWSER_USE_NO_UPDATE_CHECK: "1",
      ...command.env,
    },
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const started = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  await started;
  let stopped = false;
  const stopNow = () => {
    if (stopped) return;
    stopped = true;
    if (child.pid) signalProcessGroup(child.pid, "SIGTERM");
    setTimeout(() => {
      if (child.pid && child.exitCode === null) signalProcessGroup(child.pid, "SIGKILL");
    }, 5_000).unref();
  };
  const stop = setTimeout(stopNow, run.timeoutMs + GRACE_MS);
  if (run.signal.aborted) stopNow();
  run.signal.addEventListener("abort", stopNow, { once: true });
  const { code, signal } = await exited;
  clearTimeout(stop);
  run.signal.removeEventListener("abort", stopNow);
  // The agent's browser and workers share its process group; none may outlive the run.
  if (child.pid) signalProcessGroup(child.pid, "SIGKILL");
  await new Promise<void>((resolve) => log.end(resolve));
  let raw: string;
  try {
    raw = await readFile(resultPath, "utf8");
  } catch {
    return {
      final: "",
      failure: stopped ? "timeout" : "agent-crash",
      status: stopped ? "stopped-by-runner" : `exit ${code ?? signal}`,
      error: "The driver wrote no result; see agent.log.",
    };
  }
  const result = driverResult.parse(JSON.parse(raw));
  const outcome: ArmResult = { final: result.final, status: result.status };
  if (result.steps !== undefined) outcome.steps = result.steps;
  if (result.error) outcome.error = result.error;
  const warnings = [...(result.warnings ?? [])];
  if (stopped) warnings.push("The runner stopped the driver after it wrote its result.");
  if (warnings.length) outcome.warnings = warnings;
  const failure = failureOf(result.status);
  if (failure) outcome.failure = failure;
  return outcome;
}

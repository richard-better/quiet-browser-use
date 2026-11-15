import { CommandFailure } from "./command-failure";
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { signalProcessGroup } from "./signal-process-group";

export async function runCommandProcess(options: {
  command: readonly string[];
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  logPath: string;
  stdoutPath?: string;
  inputPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  terminationGraceMs?: number;
}) {
  if (options.signal?.aborted)
    throw new CommandFailure({ kind: "cancelled", exitCode: null, signal: null });
  const [executable, ...args] = options.command;
  if (!executable) throw new Error("Verification command is empty");
  const output = openSync(options.logPath, "wx", 0o600);
  let standardOutput: number | undefined;
  let standardInput: number | undefined;
  try {
    if (options.stdoutPath) standardOutput = openSync(options.stdoutPath, "wx", 0o600);
    if (options.inputPath) standardInput = openSync(options.inputPath, "r");
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.environment,
      detached: true,
      stdio: [standardInput ?? "ignore", standardOutput ?? output, output],
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("error", () =>
          reject(new CommandFailure({ kind: "unavailable", exitCode: null, signal: null })),
        );
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    let interruption: "cancelled" | "timeout" | undefined;
    let termination: Promise<void> | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      signalProcessGroup(child.pid, signal);
    };
    const terminate = () => {
      if (termination) return;
      signalGroup("SIGTERM");
      termination = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          try {
            signalGroup("SIGKILL");
            resolve();
          } catch (error) {
            reject(error);
          }
        }, options.terminationGraceMs ?? 5_000);
      });
    };
    const cancel = () => {
      interruption ??= "cancelled";
      terminate();
    };
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    const deadline = setTimeout(
      () => {
        interruption ??= "timeout";
        terminate();
      },
      options.timeoutMs ?? 30 * 60 * 1000,
    );
    try {
      const { code, signal } = await exited;
      clearTimeout(deadline);
      if (code !== 0 && !termination) terminate();
      await termination;
      if (interruption || code !== 0)
        throw new CommandFailure({
          kind: interruption ?? (signal ? "signal" : "exit"),
          exitCode: code,
          signal,
        });
    } finally {
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", cancel);
    }
  } finally {
    if (standardInput !== undefined) closeSync(standardInput);
    if (standardOutput !== undefined) closeSync(standardOutput);
    closeSync(output);
  }
}

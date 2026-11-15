import {
  CommandFailure,
  commandFailureSchema,
  type CommandFailureDetails,
} from "./command-failure";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { launcherEnvironment } from "./environment";

export async function runOwnedCommand(options: {
  command: readonly string[];
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  logPath: string;
  stdoutPath?: string;
  inputPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  terminationGraceMs?: number;
  ownershipDescriptor?: number;
}) {
  if (options.signal?.aborted)
    throw new CommandFailure({ kind: "cancelled", exitCode: null, signal: null });
  const { signal, ownershipDescriptor, ...command } = options;
  const supervisor = spawn(process.execPath, [join(import.meta.dir, "./command-supervisor.ts")], {
    env: launcherEnvironment(process.env),
    detached: true,
    stdio: [
      "pipe",
      "pipe",
      "ignore",
      ...(ownershipDescriptor === undefined ? [] : [ownershipDescriptor]),
    ],
  });
  let diagnostic = "";
  supervisor.stdout?.on("data", (data: Buffer) => {
    if (diagnostic.length <= 4096) diagnostic += data.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    supervisor.once("error", reject);
    supervisor.once("close", resolve);
  });
  // Only this process owns the writer. EOF also reaches the supervisor after SIGKILL.
  const cancel = () => supervisor.stdin?.end();
  supervisor.stdin?.on("error", cancel);
  supervisor.stdin?.write(`${JSON.stringify(command)}\n`);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    const code = await exited;
    if (code !== 0 || signal?.aborted) {
      let details: CommandFailureDetails;
      try {
        details = commandFailureSchema.parse(JSON.parse(diagnostic));
      } catch {
        details = { kind: "unavailable" as const, exitCode: null, signal: null };
      }
      if (signal?.aborted && code === 0)
        details = { kind: "cancelled", exitCode: null, signal: null };
      throw new CommandFailure(details);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    supervisor.stdin?.destroy();
  }
}

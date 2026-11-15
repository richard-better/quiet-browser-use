import { CommandFailure } from "./command-failure";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { runCommandProcess } from "./command-process";

const commandSchema = z
  .object({
    command: z.array(z.string()).min(1),
    cwd: z.string(),
    environment: z.record(z.string(), z.string().optional()).optional(),
    logPath: z.string(),
    stdoutPath: z.string().optional(),
    inputPath: z.string().optional(),
    timeoutMs: z.number().positive().optional(),
    terminationGraceMs: z.number().nonnegative().optional(),
  })
  .strict();

const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);
process.stdin.on("end", cancel);
const input = createInterface({ input: process.stdin });
try {
  const line = await new Promise<string>((resolve, reject) => {
    input.once("line", resolve);
    input.once("close", () => reject(new Error("Missing command")));
  });
  const command = commandSchema.parse(JSON.parse(line));
  await runCommandProcess({ ...command, signal: cancellation.signal });
} catch (error) {
  const details =
    error instanceof CommandFailure
      ? error.details
      : { kind: "unavailable", exitCode: null, signal: null };
  process.stdout.write(JSON.stringify(details) + "\n");
  process.exitCode = 1;
} finally {
  input.close();
  process.stdin.destroy();
  const processEvents: EventEmitter = process;
  processEvents.off("SIGTERM", cancel);
  processEvents.off("SIGINT", cancel);
}

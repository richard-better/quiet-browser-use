import { z } from "zod";

export const processDomainSchema = z.object({
  osBootId: z.string().min(1),
  pidns: z.string().min(1).nullable(),
});
export const processIdentitySchema = processDomainSchema.extend({
  pid: z.number().int().positive(),
  startTime: z.string().min(1),
});
export type ProcessIdentity = z.infer<typeof processIdentitySchema>;
export const spawnedProcessSchema = z
  .object({
    process: processIdentitySchema,
    argv: z.array(z.string()).min(1),
    pgid: z.number().int().positive(),
    sid: z.number().int().positive(),
  })
  .refine(
    (record) => record.pgid === record.process.pid && record.sid === record.process.pid,
    "Spawned group and session must name the leader",
  );
export type SpawnedProcess = z.infer<typeof spawnedProcessSchema>;

export function sameProcessDomain(
  left: z.infer<typeof processDomainSchema>,
  right: z.infer<typeof processDomainSchema>,
) {
  return left.osBootId === right.osBootId && left.pidns === right.pidns;
}

export const processObservationSchema = z.object({
  domain: processDomainSchema,
  processes: z.record(
    z.string(),
    processIdentitySchema
      .extend({
        sid: z.number().int().nonnegative(),
        pgid: z.number().int().nonnegative(),
      })
      .nullable(),
  ),
  groupsGone: z.record(z.string(), z.boolean()),
  sessions: z.record(z.string(), z.string().nullable()),
});
export type ProcessObservation = z.infer<typeof processObservationSchema>;

/** Invoke the trusted local binary with no request-controlled loader environment. */
export function observeLocalProcesses(
  binary: string,
  input: { pids: number[]; groups: number[]; sessions: number[] },
): ProcessObservation {
  const result = Bun.spawnSync([binary, "--process-proof"], {
    env: { LANG: "C", LC_ALL: "C" },
    stdin: Buffer.from(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    throw new Error(`Local process observation failed: ${result.stderr.toString().trim()}`);
  return processObservationSchema.parse(JSON.parse(result.stdout.toString()));
}

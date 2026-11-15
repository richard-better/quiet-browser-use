import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
export const protocol = 4;
export const fingerprintSchema = z.object({
  sourceRevision: z.string(),
  dirty: z.boolean(),
  promptFixtureHash: z.string(),
});
export type Fingerprint = z.infer<typeof fingerprintSchema>;
export function fingerprint(): Fingerprint {
  const hash = createHash("sha256");
  // Includes the neutral prompt, fixture HTML, endpoint/status configuration and collector wiring.
  for (const file of ["suite.ts", "evidence.ts"])
    hash.update(file).update(readFileSync(new URL(file, import.meta.url)));
  return {
    sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length > 0,
    promptFixtureHash: hash.digest("hex"),
  };
}
export async function createOutput(directory: string) {
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory); // Exclusive ownership for the lifetime of this immutable run directory.
}

import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

/**
 * Builds a native test helper with Cargo and returns a path to it that nothing ever replaces.
 *
 * Cargo relinks `<target>/debug/<binary>` on every build, even a fresh one: it unlinks the path
 * and links it again. A helper another test process already runs from that path, such as a
 * sandbox daemon that spawns its own executable for each command, finds no file there for that
 * moment. So the build output is copied once per content to `<target>/stable/<binary>-<hash>`,
 * created by an atomic rename and never written again.
 */
export function buildNativeHelper(options: {
  repository: string;
  target: string;
  crate: string;
  binary: string;
}): string {
  const { repository, target, crate, binary } = options;
  const build = Bun.spawnSync(
    ["cargo", "build", "--locked", "--quiet", "--target-dir", target, "-p", crate],
    { cwd: repository, stdout: "ignore", stderr: "pipe" },
  );
  if (build.exitCode !== 0)
    throw new Error(`Building ${crate} failed:\n${build.stderr.toString()}`);
  return stableCopy(join(target, "debug", binary), join(target, "stable"), binary);
}

/** Copies `built` to a content-addressed path under `directory`, unless that copy exists. */
export function stableCopy(built: string, directory: string, name: string): string {
  const hash = createHash("sha256").update(readFileSync(built)).digest("hex").slice(0, 16);
  const stable = join(directory, `${name}-${hash}`);
  if (existsSync(stable)) return stable;
  mkdirSync(directory, { recursive: true });
  const temporary = `${stable}.${process.pid}.${crypto.randomUUID()}.tmp`;
  copyFileSync(built, temporary);
  chmodSync(temporary, 0o755);
  renameSync(temporary, stable);
  return stable;
}

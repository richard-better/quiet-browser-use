import { dlopen } from "bun:ffi";
import {
  constants,
  closeSync,
  openSync,
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

function locked<T>(root: string, action: () => T): T {
  const fd = openSync(
    join(root, "registry.lock"),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  const library = dlopen(
    process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
    {
      flock: { args: ["i32", "i32"], returns: "i32" },
    },
  );
  try {
    if (library.symbols.flock(fd, 2) !== 0)
      throw new Error("Cannot lock private snapshot registry");
    return action();
  } finally {
    closeSync(fd);
    library.close();
  }
}

const recordSchema = z.object({
  path: z.string(),
  token: z.string(),
  pid: z.number().int().positive(),
  started: z.string().min(1),
});

/** Owns only fresh directories and explicitly recorded failed copies, never caller data. */
export function privateSnapshot(
  tool: string,
  root = resolve(import.meta.dir, "../../..", ".quiet/private-snapshots", tool),
) {
  root = resolve(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("Snapshot root must be a directory");
  const registry = join(root, "failed.json");
  const prune = () => {
    if (!existsSync(registry)) return true;
    let record: z.infer<typeof recordSchema>;
    try {
      record = recordSchema.parse(JSON.parse(readFileSync(registry, "utf8")));
      if (
        dirname(record.path) !== root ||
        !lstatSync(record.path).isDirectory() ||
        !lstatSync(join(record.path, ".snapshot-owner")).isFile() ||
        readFileSync(join(record.path, ".snapshot-owner"), "utf8") !== record.token
      )
        throw new Error("ownership mismatch");
    } catch {
      console.warn(
        "Dropping invalid private snapshot record; leaving unverified data alone:",
        registry,
      );
      rmSync(registry, { force: true });
      return true;
    }
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") {
        rmSync(record.path, { recursive: true, force: true });
        rmSync(registry, { force: true });
        return true;
      }
    }
    console.warn(
      "Skipping private snapshot owned by a live or uncertain PID:",
      record.pid,
      record.started,
    );
    return false;
  };
  locked(root, prune);
  const identity = spawnSync("ps", ["-p", String(process.pid), "-o", "lstart="], {
    encoding: "utf8",
  });
  if (identity.status !== 0 || !identity.stdout.trim())
    throw new Error("Cannot identify snapshot process");
  const path = mkdtempSync(join(root, "run-"));
  const token = crypto.randomUUID();
  writeFileSync(join(path, ".snapshot-owner"), token, { mode: 0o600 });
  let closed = false;
  const onExit = () => close(false);
  const onInterrupt = () => {
    close(false);
    process.exit(130);
  };
  const onTerminate = () => {
    close(false);
    process.exit(143);
  };
  const onHangup = () => {
    close(false);
    process.exit(129);
  };
  function close(success: boolean) {
    if (closed) return;
    closed = true;
    process.off("exit", onExit);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    process.off("SIGHUP", onHangup);
    if (!success && process.env.QUIET_KEEP_FAILED_SNAPSHOT === "1") {
      try {
        locked(root, () => {
          if (!prune()) throw new Error("An active process owns the kept failed snapshot");
          writeFileSync(
            registry,
            JSON.stringify({ path, token, pid: process.pid, started: identity.stdout.trim() }),
            { mode: 0o600 },
          );
        });
        console.error(`Kept failed private snapshot: ${path}`);
        return;
      } catch (error) {
        console.warn("Cannot retain private snapshot; removing it:", error);
      }
    }
    rmSync(path, { recursive: true, force: true });
  }

  process.once("exit", onExit);
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  process.once("SIGHUP", onHangup);
  return { path, close };
}

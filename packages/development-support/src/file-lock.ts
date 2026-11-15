import { dlopen } from "bun:ffi";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

const LOCK_EX = 2;
const LOCK_NB = 4;

function libraryPath() {
  if (process.platform === "darwin") return "/usr/lib/libSystem.B.dylib";
  if (process.platform === "linux") return "libc.so.6";
  throw new Error("Target locking requires macOS or Linux");
}

export type FileLock = { descriptor: number; release(): Promise<void> };

export async function acquireFileLock(path: string): Promise<FileLock> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  const library = await (async () => {
    try {
      return dlopen(libraryPath(), { flock: { args: ["i32", "i32"], returns: "i32" } });
    } catch (error) {
      await file.close();
      throw error;
    }
  })();
  try {
    if (!(await file.stat()).isFile()) throw new Error("Target lock is not a regular file");
    if (library.symbols.flock(file.fd, LOCK_EX | LOCK_NB) !== 0)
      throw new Error("Target lock is held or unavailable");
    await file.truncate(0);
    await file.writeFile(JSON.stringify({ pid: process.pid }));
  } catch (error) {
    try {
      await file.close();
    } finally {
      library.close();
    }
    throw error;
  }
  let released = false;
  return {
    descriptor: file.fd,
    release: async () => {
      if (released) return;
      released = true;
      // Keep the inode stable so contenders always lock the same file.
      try {
        await file.close();
      } finally {
        library.close();
      }
    },
  };
}

/**
 * Waits until the lock at `path` is free, then holds it. `onWait` runs once if another process
 * holds it first.
 */
export async function waitForFileLock(
  path: string,
  options: { signal?: AbortSignal; pollMs?: number; onWait?: () => void } = {},
): Promise<FileLock> {
  let waited = false;
  for (;;) {
    options.signal?.throwIfAborted();
    try {
      return await acquireFileLock(path);
    } catch (error) {
      if (!(error instanceof Error && error.message === "Target lock is held or unavailable"))
        throw error;
    }
    if (!waited) options.onWait?.();
    waited = true;
    await Bun.sleep(options.pollMs ?? 2_000);
  }
}

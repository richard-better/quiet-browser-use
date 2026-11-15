import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireFileLock, waitForFileLock } from "./file-lock";
import { createServer } from "node:net";
import { z } from "zod";

test("a live process excludes contenders and SIGKILL releases the same lock inode", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-file-lock-"));
  const path = join(directory, "target.lock");
  let ready!: () => void;
  const locked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const server = createServer((socket) =>
    socket.once("data", () => {
      socket.end();
      ready();
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const script = `import {connect} from "node:net"; import {acquireFileLock} from ${JSON.stringify(join(import.meta.dir, "file-lock.ts"))}; const lease=await acquireFileLock(${JSON.stringify(path)}); const socket=connect(${port},"127.0.0.1",()=>socket.write("locked")); process.once("SIGTERM",async()=>{await lease.release();process.exit();}); setInterval(()=>{},1000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  let lease: Awaited<ReturnType<typeof acquireFileLock>> | undefined;
  try {
    await Promise.race([
      locked,
      child.exited.then(() => {
        throw new Error("Lock owner exited before readiness");
      }),
    ]);
    const inode = (await stat(path)).ino;
    await expect(acquireFileLock(path)).rejects.toThrow("held or unavailable");
    child.kill("SIGKILL");
    await child.exited;
    lease = await acquireFileLock(path);
    expect((await stat(path)).ino).toBe(inode);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await lease.release();
    lease = await acquireFileLock(path);
    expect((await stat(path)).ino).toBe(inode);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await lease?.release();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy lock directories and symlinks fail closed without deleting owner state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-file-lock-"));
  try {
    const legacy = join(directory, "legacy");
    await mkdir(legacy);
    await expect(acquireFileLock(legacy)).rejects.toThrow();
    expect((await stat(legacy)).isDirectory()).toBe(true);
    const owner = join(directory, "owner");
    await writeFile(owner, "existing owner");
    const link = join(directory, "linked");
    await symlink(owner, link);
    await expect(acquireFileLock(link)).rejects.toThrow();
    expect(await readFile(owner, "utf8")).toBe("existing owner");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a waiting lock holds once the owner releases it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-file-lock-"));
  const path = join(directory, "build.lock");
  const owner = await acquireFileLock(path);
  try {
    let waits = 0;
    const waiting = waitForFileLock(path, { pollMs: 10, onWait: () => waits++ });
    await Bun.sleep(50);
    expect(waits).toBe(1);
    await owner.release();
    const lease = await waiting;
    await expect(acquireFileLock(path)).rejects.toThrow("held or unavailable");
    await lease.release();
  } finally {
    await owner.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a waiting lock stops when aborted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-file-lock-"));
  const path = join(directory, "build.lock");
  const owner = await acquireFileLock(path);
  try {
    const controller = new AbortController();
    const waiting = waitForFileLock(path, { pollMs: 10, signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toThrow();
  } finally {
    await owner.release();
    await rm(directory, { recursive: true, force: true });
  }
});

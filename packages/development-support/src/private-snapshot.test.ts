import { expect, test } from "./settled-test";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { privateSnapshot } from "./private-snapshot";

// The contract is private bytes disappearing, including partial setup and abrupt exits.
test("success and failure delete copies, opt-in preserves live-process failures", () => {
  const root = mkdtempSync(join(tmpdir(), "private-snapshot-test-"));
  const previous = process.env.QUIET_KEEP_FAILED_SNAPSHOT;
  try {
    delete process.env.QUIET_KEEP_FAILED_SNAPSHOT;
    for (const success of [true, false]) {
      const run = privateSnapshot("fixture", root);
      writeFileSync(join(run.path, "private"), "synthetic private data");
      run.close(success);
      expect(existsSync(run.path)).toBe(false);
    }
    process.env.QUIET_KEEP_FAILED_SNAPSHOT = "1";
    const first = privateSnapshot("fixture", root);
    first.close(false);
    expect(existsSync(first.path)).toBe(true);
    const second = privateSnapshot("fixture", root);
    expect(existsSync(first.path)).toBe(true);
    const concurrent = privateSnapshot("fixture", root);
    second.close(false);
    concurrent.close(false);
    expect(existsSync(second.path)).toBe(false);
    expect(existsSync(concurrent.path)).toBe(false);
    const success = privateSnapshot("fixture", root);
    success.close(true);
    expect(existsSync(concurrent.path)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.QUIET_KEEP_FAILED_SNAPSHOT;
    else process.env.QUIET_KEEP_FAILED_SNAPSHOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`${signal} removes the exact active directory without touching neighbours`, async () => {
    const root = mkdtempSync(join(tmpdir(), "snapshot-signal-"));
    const script = join(root, "child.ts");
    writeFileSync(
      script,
      `
      import { privateSnapshot } from ${JSON.stringify(new URL("./private-snapshot.ts", import.meta.url).pathname)};
      const run = privateSnapshot("fixture", ${JSON.stringify(join(root, "runs"))});
      console.log(run.path);
      setInterval(() => {}, 1000);
    `,
    );
    const child = Bun.spawn([process.execPath, script], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, QUIET_KEEP_FAILED_SNAPSHOT: "" },
    });
    try {
      const reader = child.stdout.getReader();
      const output = await reader.read();
      const path = new TextDecoder().decode(output.value).trim();
      expect(existsSync(path)).toBe(true);
      child.kill(signal);
      expect(await child.exited).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(script)).toBe(true);
    } finally {
      child.kill();
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a failed record naming a live run never deletes its private bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-overlap-"));
  const active = privateSnapshot("fixture", root);
  try {
    const token = readFileSync(join(active.path, ".snapshot-owner"), "utf8");
    writeFileSync(
      join(root, "failed.json"),
      JSON.stringify({
        path: active.path,
        token,
        pid: process.pid,
        started: "live process",
      }),
    );
    const next = privateSnapshot("fixture", root);
    expect(existsSync(active.path)).toBe(true);
    next.close(true);
  } finally {
    active.close(true);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const kind of ["missing", "symlink", "unmarked", "mismatch", "invalid"] as const) {
  test(`invalid ${kind} record cannot block later runs or delete unowned data`, () => {
    const root = mkdtempSync(join(tmpdir(), "snapshot-stale-"));
    const path = join(root, "unowned");
    try {
      if (kind === "symlink") symlinkSync(root, path);
      if (kind === "unmarked" || kind === "mismatch") mkdirSync(path);
      if (kind === "mismatch") writeFileSync(join(path, ".snapshot-owner"), "someone else");
      writeFileSync(
        join(root, "failed.json"),
        kind === "invalid"
          ? "{"
          : JSON.stringify({ path, token: "missing", pid: 2147483647, started: "gone" }),
      );
      const next = privateSnapshot("fixture", root);
      next.close(true);
      expect(existsSync(join(root, "failed.json"))).toBe(false);
      if (kind === "symlink" || kind === "unmarked" || kind === "mismatch")
        expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("retention failure falls back to deleting the current copy", () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-retain-"));
  const previous = process.env.QUIET_KEEP_FAILED_SNAPSHOT;
  const run = privateSnapshot("fixture", root);
  try {
    process.env.QUIET_KEEP_FAILED_SNAPSHOT = "1";
    rmSync(join(root, "registry.lock"));
    symlinkSync(join(root, "missing-lock"), join(root, "registry.lock"));
    expect(() => run.close(false)).not.toThrow();
    expect(existsSync(run.path)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.QUIET_KEEP_FAILED_SNAPSHOT;
    else process.env.QUIET_KEEP_FAILED_SNAPSHOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

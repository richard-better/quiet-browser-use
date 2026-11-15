import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stableCopy } from "./native-helper";

test("a relinked build keeps the path a running helper started from", () => {
  const root = mkdtempSync(join(tmpdir(), "native-helper-"));
  try {
    const built = join(root, "debug/helper");
    const stable = join(root, "stable");
    mkdirSync(join(root, "debug"));
    writeFileSync(built, "first build");
    const running = stableCopy(built, stable, "helper");
    const inode = statSync(running).ino;

    // Cargo's fresh build unlinks its output and links the same bytes again.
    unlinkSync(built);
    writeFileSync(built, "first build");
    expect(stableCopy(built, stable, "helper")).toBe(running);
    expect(statSync(running).ino).toBe(inode);

    // New sources get their own path; the one still running is left as it was.
    writeFileSync(built, "second build");
    const next = stableCopy(built, stable, "helper");
    expect(next).not.toBe(running);
    expect(readFileSync(running, "utf8")).toBe("first build");
    expect(readFileSync(next, "utf8")).toBe("second build");
    expect(statSync(next).mode & 0o777).toBe(0o755);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

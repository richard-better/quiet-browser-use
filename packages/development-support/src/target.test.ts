import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCheckout, resolveTarget, targetNameSchema, type CheckoutContext } from "./target";

const source = (worktreeRoot: string): CheckoutContext => ({
  imageNamespace: `quiet-dev-${worktreeRoot.slice(-4)}`,

  worktreeRoot,
});

describe("development target identity", () => {
  test("keeps the checkout identity stable across source edits, plan edits, staging and commits", async () => {
    const root = await mkdtemp(join(tmpdir(), "quiet-source-"));
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: root });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    };
    try {
      git("init", "--quiet");
      await writeFile(join(root, "source.ts"), "initial\n");
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "fixture",
      );
      await writeFile(join(root, "source.ts"), "first edit\n");
      const first = await resolveCheckout(root);
      await writeFile(join(root, "source.ts"), "second edit\n");
      const second = await resolveCheckout(root);
      expect(first).toEqual(second);
      await writeFile(join(root, "plan.md"), "plan edit\n");
      await writeFile(join(root, "new.ts"), "new input\n");
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "edit",
      );
      expect(await resolveCheckout(root)).toEqual(first);
      await rm(join(root, "source.ts"));
      expect(await resolveCheckout(root)).toEqual(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("rejects traversal, the retired main target, and unsafe target names", () => {
    for (const name of [
      "quiet-local",
      "main",
      "../main",
      "a/b",
      "UPPER",
      "-leading",
      "trailing-",
      "with space",
    ]) {
      expect(() => targetNameSchema.parse(name)).toThrow();
    }
    expect(targetNameSchema.parse("auth-experiment")).toBe("auth-experiment");
  });

  test("resolves named targets only beneath the canonical worktree", () => {
    expect(resolveTarget("auth-experiment", source("/worktree"))).toMatchObject({
      home: "/worktree/.quiet/targets/auth-experiment",
      ownership: "worktree",
    });
    expect(() => resolveTarget("main", source("/worktree"))).toThrow("main target under ~/.quiet");
  });
});

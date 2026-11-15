import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { fileMasterKey, keychainMasterKey } from "./master-key";

const directories: string[] = [];
async function tempDir() {
  const directory = await mkdtemp(join(tmpdir(), "vault-key-"));
  directories.push(directory);
  return directory;
}
afterAll(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("file master key", () => {
  test("creates a 32-byte key with mode 0600 on first load and returns it afterwards", async () => {
    const path = join(await tempDir(), "nested", "master.key");
    const source = fileMasterKey(path);
    const first = await source.load();
    expect(first.length).toBe(32);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(Buffer.from(await source.load()).equals(Buffer.from(first))).toBe(true);
    expect((await readFile(path)).equals(Buffer.from(first))).toBe(true);
  });

  test("refuses a symlink, even one pointing at a valid key", async () => {
    const directory = await tempDir();
    const target = join(directory, "real.key");
    await writeFile(target, randomBytes(32), { mode: 0o600 });
    const link = join(directory, "link.key");
    await symlink(target, link);
    await expect(fileMasterKey(link).load()).rejects.toThrow("symlink");
  });

  test("refuses a file whose mode is not 0600", async () => {
    const path = join(await tempDir(), "master.key");
    await writeFile(path, randomBytes(32));
    await chmod(path, 0o644);
    await expect(fileMasterKey(path).load()).rejects.toThrow("mode 0600");
  });

  test("refuses a key file that is not 32 bytes", async () => {
    const path = join(await tempDir(), "master.key");
    await writeFile(path, randomBytes(31), { mode: 0o600 });
    await expect(fileMasterKey(path).load()).rejects.toThrow("32 bytes");
  });

  test("refuses a path that is not a regular file", async () => {
    const path = join(await tempDir(), "master.key");
    await mkdir(path, { mode: 0o700 });
    await expect(fileMasterKey(path).load()).rejects.toThrow();
  });
});

describe("keychain master key", () => {
  test.skipIf(process.platform !== "darwin")(
    "creates an item once and returns the same 32 bytes afterwards",
    async () => {
      const service = `com.quiet.vault.test.${crypto.randomUUID()}`;
      const account = "test";
      try {
        const source = keychainMasterKey({ service, account });
        const created = await source.load();
        expect(created.length).toBe(32);
        const again = await keychainMasterKey({ service, account }).load();
        expect(Buffer.from(again).equals(Buffer.from(created))).toBe(true);
      } finally {
        Bun.spawnSync(["/usr/bin/security", "delete-generic-password", "-s", service]);
      }
    },
  );
});

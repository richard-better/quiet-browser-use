import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "@quietlabs/development-support/settled-test";
import { mkdtemp, rm, stat, readdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Vault } from "./vault";

const openVaults: Vault[] = [];
const directories: string[] = [];

async function openVault(masterKey = randomBytes(32), path?: string) {
  const directory = path ? undefined : await mkdtemp(join(tmpdir(), "vault-"));
  if (directory) directories.push(directory);
  const vault = await Vault.open({ path: path ?? join(directory!, "vault.sqlite"), masterKey });
  openVaults.push(vault);
  return { path: path ?? join(directory!, "vault.sqlite"), vault, masterKey };
}

afterEach(async () => {
  for (const vault of openVaults.splice(0)) vault.close();
  for (const directory of directories.splice(0))
    await rm(directory, { force: true, recursive: true });
});

describe("Vault secrets", () => {
  test("round trips values and lists sorted references without values", async () => {
    const { vault } = await openVault();
    await vault.put("personal-data/email/account-2", "second");
    await vault.put("codex-oauth", "token-value");
    expect(await vault.get("codex-oauth")).toBe("token-value");
    expect(await vault.get("missing")).toBeNull();
    expect(await vault.references()).toEqual(["codex-oauth", "personal-data/email/account-2"]);
    await vault.put("codex-oauth", "rotated");
    expect(await vault.get("codex-oauth")).toBe("rotated");
    await vault.delete("codex-oauth");
    expect(await vault.get("codex-oauth")).toBeNull();
    expect(await vault.references()).toEqual(["personal-data/email/account-2"]);
  });

  test("keeps plaintext out of the database file", async () => {
    const { path, vault } = await openVault();
    await vault.put("secret-name", "plaintext-needle-value");
    vault.close();
    const raw = new Database(path, { readonly: true });
    const rows = raw.query<{ ciphertext: Uint8Array }, []>("SELECT ciphertext FROM secrets").all();
    raw.close();
    expect(Buffer.from(rows[0]!.ciphertext).includes("plaintext-needle-value")).toBe(false);
  });

  test("reopens with the same master key and refuses a different one", async () => {
    const masterKey = randomBytes(32);
    const { path, vault } = await openVault(masterKey);
    await vault.put("codex-oauth", "kept");
    vault.close();
    openVaults.pop();
    const reopened = await openVault(masterKey, path);
    expect(await reopened.vault.get("codex-oauth")).toBe("kept");
    await expect(openVault(randomBytes(32), path)).rejects.toThrow("does not match");
  });

  test("refuses a master key of the wrong length", async () => {
    await expect(openVault(randomBytes(16))).rejects.toThrow("32 bytes");
  });

  test("detects a flipped ciphertext byte", async () => {
    const { path, vault, masterKey } = await openVault();
    await vault.put("codex-oauth", "value");
    vault.close();
    openVaults.pop();
    const raw = new Database(path);
    const row = raw
      .query<{ ciphertext: Uint8Array }, []>(
        "SELECT ciphertext FROM secrets WHERE name = 'codex-oauth'",
      )
      .get();
    if (!row) throw new Error("Missing codex-oauth row.");
    const tampered = new Uint8Array(row.ciphertext);
    tampered[0] = tampered[0]! ^ 0x01;
    raw.query("UPDATE secrets SET ciphertext = ? WHERE name = 'codex-oauth'").run(tampered);
    raw.close();
    const reopened = await openVault(masterKey, path);
    await expect(reopened.vault.get("codex-oauth")).rejects.toThrow("failed authentication");
  });

  test("binds each ciphertext to its row so a copy to another row fails", async () => {
    const { path, vault, masterKey } = await openVault();
    await vault.put("first", "alpha");
    await vault.put("second", "beta");
    vault.close();
    openVaults.pop();
    const raw = new Database(path);
    const source = raw
      .query<{ nonce: Uint8Array; ciphertext: Uint8Array }, []>(
        "SELECT nonce, ciphertext FROM secrets WHERE name = 'first'",
      )
      .get();
    if (!source) throw new Error("Missing first row.");
    raw
      .query("UPDATE secrets SET nonce = ?1, ciphertext = ?2 WHERE name = 'second'")
      .run(source.nonce, source.ciphertext);
    raw.close();
    const reopened = await openVault(masterKey, path);
    await expect(reopened.vault.get("second")).rejects.toThrow("failed authentication");
  });
});

describe("Vault.openReadOnly", () => {
  test("reads a secret from a vault that is open for writing, and leaves the files untouched", async () => {
    const { path, vault, masterKey } = await openVault();
    await vault.put("integration-key:anthropic", "sk-test");
    const directory = join(path, "..");
    const filesBefore = await readdir(directory);
    const modifiedBefore = (await stat(path)).mtimeMs;

    const reader = Vault.openReadOnly({ path, masterKey });
    try {
      expect(await reader.get("integration-key:anthropic")).toBe("sk-test");
      expect(await reader.get("missing")).toBeNull();
      expect("put" in reader).toBe(false);
    } finally {
      reader.close();
    }

    expect(await readdir(directory)).toEqual(filesBefore);
    expect((await stat(path)).mtimeMs).toBe(modifiedBefore);
    await vault.put("later", "still writable");
    expect(await vault.get("later")).toBe("still writable");
  });

  test("refuses a missing file without creating it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vault-"));
    directories.push(directory);
    const path = join(directory, "vault.sqlite");
    expect(() => Vault.openReadOnly({ path, masterKey: randomBytes(32) })).toThrow();
    expect(await readdir(directory)).toEqual([]);
  });

  test("refuses a different master key and a file without the vault tables", async () => {
    const { path } = await openVault();
    expect(() => Vault.openReadOnly({ path, masterKey: randomBytes(32) })).toThrow(
      "does not match",
    );
    const directory = await mkdtemp(join(tmpdir(), "vault-"));
    directories.push(directory);
    const bare = join(directory, "bare.sqlite");
    new Database(bare, { create: true }).close();
    expect(() => Vault.openReadOnly({ path: bare, masterKey: randomBytes(32) })).toThrow();
  });
});

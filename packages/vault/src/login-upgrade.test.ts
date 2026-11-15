import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "@quietlabs/development-support/settled-test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loginAad, VaultCipher } from "./cipher";
import { Vault } from "./vault";

const directories: string[] = [];
const vaults: Vault[] = [];

afterEach(async () => {
  for (const vault of vaults.splice(0)) vault.close();
  for (const directory of directories.splice(0))
    await rm(directory, { force: true, recursive: true });
});

const v1Record = (agentAccess: boolean, name: string) => ({
  agentAccess,
  createdAt: "2026-10-01T00:00:00.000Z",
  name,
  password: `${name}-password`,
  revision: `revision-${name}`,
  trashedAt: null,
  updatedAt: "2026-10-02T00:00:00.000Z",
  uris: [{ uri: "https://site.example.test" }],
  username: "owner",
  version: 1,
});

/** A vault file as the release before access levels left it, holding the given sealed rows. */
async function vaultFile(rows: readonly (readonly [id: string, record: object])[]) {
  const directory = await mkdtemp(join(tmpdir(), "vault-upgrade-"));
  directories.push(directory);
  const path = join(directory, "vault.sqlite");
  const masterKey = randomBytes(32);
  (await Vault.open({ path, masterKey })).close();
  const cipher = new VaultCipher(masterKey);
  const db = new Database(path);
  db.query("DELETE FROM meta WHERE name = 'logins_format'").run();
  for (const [id, record] of rows) {
    const sealed = cipher.seal(loginAad(id), Buffer.from(JSON.stringify(record), "utf8"));
    db.query(
      "INSERT INTO logins (id, nonce, ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      id,
      sealed.nonce,
      sealed.ciphertext,
      "2026-10-01T00:00:00.000Z",
      "2026-10-02T00:00:00.000Z",
    );
  }
  db.close();
  const open = async () => {
    const vault = await Vault.open({ path, masterKey });
    vaults.push(vault);
    return vault;
  };
  const rawRows = () => {
    const raw = new Database(path, { readonly: true });
    const all = raw.query("SELECT * FROM logins ORDER BY id").all();
    raw.close();
    return all;
  };
  const unsealed = (id: string) => {
    const raw = new Database(path, { readonly: true });
    const row = raw
      .query<{ nonce: Uint8Array; ciphertext: Uint8Array }, [string]>(
        "SELECT nonce, ciphertext FROM logins WHERE id = ?",
      )
      .get(id);
    raw.close();
    if (!row) throw new Error(`No login row ${id}.`);
    return JSON.parse(cipher.open(loginAad(id), row).toString("utf8"));
  };
  return { open, rawRows, path, masterKey, unsealed };
}

describe("login record upgrade", () => {
  test("keeps every stored field and secret, for every old agentAccess value", async () => {
    const trashed = { ...v1Record(false, "trashed"), trashedAt: "2026-10-03T00:00:00.000Z" };
    const older = [
      ["granted", v1Record(true, "granted"), "review"],
      ["withheld", v1Record(false, "withheld"), "ask"],
      ["trashed", trashed, "ask"],
    ] as const;
    const { open, unsealed } = await vaultFile(older.map(([id, record]) => [id, record]));
    (await open()).close();
    vaults.length = 0;

    for (const [id, record, access] of older) {
      const { agentAccess: _gone, version: _old, ...kept } = record;
      expect(unsealed(id)).toEqual({ ...kept, access, version: 2 });
    }
  });

  test("leaves the vault's other secrets alone", async () => {
    const { open } = await vaultFile([["one", v1Record(true, "one")]]);
    const first = await open();
    await first.put("integration-key", "integration-secret");
    first.close();
    vaults.length = 0;
    expect(await (await open()).get("integration-key")).toBe("integration-secret");
  });

  test("a process killed partway leaves every row readable, and the next open finishes", async () => {
    const rows = ["a", "b", "c"].map((id) => [id, v1Record(id === "b", id)] as const);
    const { open, rawRows, path, masterKey } = await vaultFile(rows);
    const before = rawRows();

    // The real upgrade through `Vault.open`, killed after it has rewritten two rows.
    const child = Bun.spawnSync(
      [process.execPath, "run", join(import.meta.dir, "login-upgrade.crash.ts")],
      {
        env: { ...process.env, VAULT_PATH: path, VAULT_KEY: masterKey.toString("base64") },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(child.signalCode ?? child.exitCode, child.stderr.toString()).toBe("SIGKILL");
    expect(child.stdout.toString()).toContain("rewrote-2-rows");
    expect(child.stdout.toString()).not.toContain("finished-without-crashing");
    expect(rawRows()).toEqual(before);

    const { logins } = await open();
    expect((await logins.get("b")).access).toBe("review");
    for (const id of ["a", "c"]) {
      expect((await logins.get(id)).access).toBe("ask");
      expect((await logins.reveal(id)).password).toBe(`${id}-password`);
    }
  });

  test("no login gains access, and revisions and dates survive", async () => {
    const { open } = await vaultFile([
      ["granted", v1Record(true, "granted")],
      ["withheld", v1Record(false, "withheld")],
    ]);
    const { logins } = await open();
    expect(await logins.get("granted")).toMatchObject({
      access: "review",
      revision: "revision-granted",
      updatedAt: "2026-10-02T00:00:00.000Z",
    });
    expect((await logins.get("withheld")).access).toBe("ask");
    expect((await logins.reveal("withheld")).password).toBe("withheld-password");
  });

  test("opening again rewrites nothing", async () => {
    const { open, rawRows } = await vaultFile([["one", v1Record(true, "one")]]);
    (await open()).close();
    vaults.length = 0;
    const once = rawRows();
    (await open()).close();
    vaults.length = 0;
    expect(rawRows()).toEqual(once);
  });

  test("finishes a vault holding both formats", async () => {
    const { open } = await vaultFile([
      [
        "current",
        {
          ...v1Record(false, "current"),
          agentAccess: undefined,
          access: "always",
          version: 2,
        },
      ],
      ["older", v1Record(true, "older")],
    ]);
    const { logins } = await open();
    expect((await logins.get("current")).access).toBe("always");
    expect((await logins.get("older")).access).toBe("review");
  });

  test.each([
    ["an unknown record version", { ...v1Record(true, "bad"), version: 3 }],
    ["an invalid record", { name: "missing fields", version: 1 }],
  ])("refuses %s and writes nothing", async (_name, bad) => {
    const { open, rawRows } = await vaultFile([
      ["a", v1Record(true, "a")],
      ["z", bad],
    ]);
    const before = rawRows();
    await expect(open()).rejects.toThrow();
    expect(rawRows()).toEqual(before);
  });

  test("refuses a ciphertext moved from another row, and writes nothing", async () => {
    const { open, rawRows, path } = await vaultFile([
      ["a", v1Record(true, "a")],
      ["b", v1Record(true, "b")],
    ]);
    const db = new Database(path);
    db.query(
      "UPDATE logins SET nonce = (SELECT nonce FROM logins WHERE id = 'a'), ciphertext = (SELECT ciphertext FROM logins WHERE id = 'a') WHERE id = 'b'",
    ).run();
    db.close();
    const before = rawRows();
    await expect(open()).rejects.toThrow();
    expect(rawRows()).toEqual(before);
  });
});

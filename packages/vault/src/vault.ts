import { Database } from "bun:sqlite";
import { chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { assertMasterKey, deriveKeyId, secretAad, VaultCipher } from "./cipher";
import { VaultStore } from "./vault-core";

export interface VaultOptions {
  path: string;
  masterKey: Uint8Array;
}

/** A vault opened without write access: it can read one secret and nothing else. */
export class ReadOnlyVault {
  constructor(
    private readonly database: Database,
    private readonly cipher: VaultCipher,
  ) {}
  async get(name: string): Promise<string | null> {
    const row = this.database
      .query<{ nonce: Uint8Array; ciphertext: Uint8Array }, [string]>(
        "SELECT nonce, ciphertext FROM secrets WHERE name = ?",
      )
      .get(name);
    if (!row) return null;
    return this.cipher.open(secretAad(name), row).toString("utf8");
  }
  close() {
    this.database.close();
  }
}

/** Native file-backed facade. Portable hosts inject an opened database into VaultStore. */
export class Vault extends VaultStore {
  private constructor(
    private readonly nativeDatabase: Database,
    masterKey: Uint8Array,
  ) {
    super(nativeDatabase, masterKey);
  }
  static async open(options: VaultOptions) {
    assertMasterKey(options.masterKey);
    await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
    const db = new Database(options.path, { create: true });
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA busy_timeout = 5000;");
      const vault = new Vault(db, options.masterKey);
      const { records } = vault.logins;
      if (records.needsUpgrade()) db.transaction(() => records.upgrade())();
      await chmod(options.path, 0o600).catch(() => undefined);
      return vault;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  /**
   * Opens an existing vault for reading one secret. It never creates the file, runs no schema
   * statements or pragmas, and so is safe against a vault another process has open.
   */
  static openReadOnly(options: VaultOptions) {
    assertMasterKey(options.masterKey);
    const db = new Database(options.path, { readonly: true, create: false });
    try {
      const stored = db
        .query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'key_id'")
        .get();
      if (!stored) throw new Error("Vault has no key id.");
      if (stored.value !== deriveKeyId(options.masterKey))
        throw new Error("Vault master key does not match this vault.");
      return new ReadOnlyVault(db, new VaultCipher(options.masterKey));
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close() {
    this.nativeDatabase.close();
  }
}

import type { SqlDatabase } from "@quietlabs/sql";
import { assertMasterKey, deriveKeyId, secretAad, VaultCipher } from "./cipher";
import { LoginStore } from "./logins";

export { LoginError, LoginStore } from "./logins";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS secrets (
  name TEXT PRIMARY KEY,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logins (
  id TEXT PRIMARY KEY,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

type SecretRow = { nonce: Uint8Array; ciphertext: Uint8Array };

/** Encrypted owner records on an already opened host SQL database. The host owns its lifetime. */
export class VaultStore {
  readonly logins: LoginStore;
  private readonly cipher: VaultCipher;
  constructor(
    private readonly db: SqlDatabase,
    masterKey: Uint8Array,
  ) {
    assertMasterKey(masterKey);
    db.transaction(() => {
      db.exec(SCHEMA);
      const keyId = deriveKeyId(masterKey);
      const stored = db
        .query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'key_id'")
        .get();
      if (!stored) db.query("INSERT INTO meta (name, value) VALUES ('key_id', ?)").run(keyId);
      else if (stored.value !== keyId)
        throw new Error("Vault master key does not match this vault.");
    })();
    this.cipher = new VaultCipher(masterKey);
    this.logins = new LoginStore(db, this.cipher);
  }

  /** The credential store shape personal-data reads integration secrets through. */
  async get(name: string): Promise<string | null> {
    return this.readSecret(name);
  }

  readSecret(name: string): string | null {
    const row = this.db
      .query<SecretRow, [string]>("SELECT nonce, ciphertext FROM secrets WHERE name = ?")
      .get(name);
    if (!row) return null;
    return this.cipher.open(secretAad(name), row).toString("utf8");
  }

  async put(name: string, value: string): Promise<void> {
    this.writeSecret(name, value);
  }

  writeSecret(name: string, value: string): void {
    const now = new Date().toISOString();
    const sealed = this.cipher.seal(secretAad(name), Buffer.from(value, "utf8"));
    this.db
      .query(
        `INSERT INTO secrets (name, nonce, ciphertext, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           nonce = excluded.nonce,
           ciphertext = excluded.ciphertext,
           updated_at = excluded.updated_at`,
      )
      .run(name, sealed.nonce, sealed.ciphertext, now, now);
  }

  async delete(name: string): Promise<void> {
    this.removeSecret(name);
  }

  removeSecret(name: string): void {
    this.db.query("DELETE FROM secrets WHERE name = ?").run(name);
  }

  /** Names of stored secrets, sorted; never values. */
  async references(): Promise<string[]> {
    return this.secretReferences();
  }

  secretReferences(): string[] {
    return this.db
      .query<{ name: string }, []>("SELECT name FROM secrets ORDER BY name")
      .all()
      .map(({ name }) => name);
  }
}

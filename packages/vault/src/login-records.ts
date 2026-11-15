import type { SqlDatabase } from "@quietlabs/sql";
import {
  createLoginSchema,
  credentialRevisionSchema,
  loginAccessSchema,
  loginDetailSchema,
  loginSummarySchema,
  loginUriSchema,
  updateLoginSchema,
} from "./login-contract";
import { z } from "zod";

import type { VaultCipher } from "./cipher";
import { loginAad } from "./cipher";

export class LoginError extends Error {
  constructor(readonly reason: "conflict" | "not_found") {
    super(`Vault login failed: ${reason}.`);
    this.name = "LoginError";
  }
}

const storedLoginSchema = z
  .object({
    access: loginAccessSchema,
    createdAt: z.iso.datetime(),
    name: z.string().trim().min(1).max(200),
    password: z.string().min(1).max(4_096),
    revision: credentialRevisionSchema,
    trashedAt: z.iso.datetime().nullable(),
    updatedAt: z.iso.datetime(),
    uris: z.array(loginUriSchema).min(1).max(20),
    username: z.string().max(500),
    version: z.literal(2),
  })
  .strict();

export type StoredLogin = z.infer<typeof storedLoginSchema>;

/** A record from before access levels: `agentAccess` allowed reviewed sign-ins, otherwise none. */
const storedLoginV1Schema = storedLoginSchema
  .omit({ access: true, version: true })
  .extend({ agentAccess: z.boolean(), version: z.literal(1) })
  .strict();
/** Which `meta` row holds the format every login row is known to be in. */
const FORMAT_KEY = "logins_format";
const CURRENT_FORMAT = "2";

/**
 * Logins the owner keeps for the browser. Each login is one sealed JSON record; revisions and
 * conflicts follow the Psono-backed controller this replaces.
 */
export class LoginRecords {
  constructor(
    private readonly db: SqlDatabase,
    private readonly cipher: VaultCipher,
    private readonly clock: () => Date = () => new Date(),
    private readonly randomUuid: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  /** Live (untrashed) logins matching `query` on name, username, or URI. Never includes secrets. */
  list(query = "") {
    const normalized = query.trim().toLocaleLowerCase();
    const matches = (values: string[]) =>
      normalized ? values.some((value) => value.toLocaleLowerCase().includes(normalized)) : true;
    const logins = this.all()
      .filter(({ record }) => !record.trashedAt)
      .filter(({ record }) =>
        matches([record.name, record.username, ...record.uris.map(({ uri }) => uri)]),
      )
      .sort((left, right) => left.record.name.localeCompare(right.record.name))
      .map(({ id, record }) => loginSummarySchema.parse(summarize(id, record)));
    return { logins };
  }

  /** Every untrashed login, metadata only: an agent can see a login whatever its access level. */
  agentLogins() {
    return this.all()
      .filter(({ record }) => !record.trashedAt)
      .map(({ id, record }) => loginDetailSchema.parse(detail(id, record)));
  }

  /**
   * The password for an approved fill, read with the revision the approval was given for, so the
   * approved record and the returned secret are the same one. Any change to a login moves its
   * revision. Returns null when the login is missing or trashed.
   */
  agentPassword(id: string, revision: string): string | null {
    const record = this.find(id);
    if (!record || record.trashedAt) return null;
    assertRevision(record.revision, revision);
    return record.password;
  }

  get(id: string) {
    return loginDetailSchema.parse(detail(id, this.require(id)));
  }

  create(rawInput: z.infer<typeof createLoginSchema>) {
    const input = createLoginSchema.parse(rawInput);
    const now = this.clock().toISOString();
    const id = this.randomUuid();
    const record = storedLoginSchema.parse({
      access: input.access ?? "ask",
      createdAt: now,
      name: input.name,
      password: input.password,
      revision: this.randomUuid(),
      trashedAt: null,
      updatedAt: now,
      uris: input.uris,
      username: input.username,
      version: 2,
    });
    this.insert(id, record);
    return loginDetailSchema.parse(detail(id, record));
  }

  update(rawInput: z.infer<typeof updateLoginSchema>) {
    const input = updateLoginSchema.parse(rawInput);
    const current = this.require(input.credentialId);
    assertRevision(current.revision, input.revision);
    const record = storedLoginSchema.parse({
      ...current,
      access: input.access ?? current.access,
      name: input.name ?? current.name,
      password: input.password ?? current.password,
      uris: input.uris ?? current.uris,
      username: input.username ?? current.username,
      ...this.touched(),
    });
    this.replace(input.credentialId, record);
    return loginDetailSchema.parse(detail(input.credentialId, record));
  }

  reveal(id: string) {
    return { password: this.require(id).password };
  }

  /** Moves a login to the trash. A restored login asks the owner again, whatever it had before. */
  trash(id: string, revision?: z.infer<typeof credentialRevisionSchema>) {
    const current = this.require(id);
    if (revision) assertRevision(current.revision, revision);
    const touched = this.touched();
    const record = storedLoginSchema.parse({
      ...current,
      ...touched,
      access: "ask",
      trashedAt: touched.updatedAt,
    });
    this.replace(id, record);
    return { id, restoreEligible: true as const, trashedAt: touched.updatedAt };
  }

  restore(id: string) {
    const current = this.require(id);
    const record = storedLoginSchema.parse({ ...current, ...this.touched(), trashedAt: null });
    this.replace(id, record);
    return loginDetailSchema.parse(detail(id, record));
  }

  setAccess(id: string, revision: string, access: z.infer<typeof loginAccessSchema>) {
    const current = this.require(id);
    assertRevision(current.revision, revision);
    const record = storedLoginSchema.parse({
      ...current,
      ...this.touched(),
      access: loginAccessSchema.parse(access),
    });
    this.replace(id, record);
    return loginDetailSchema.parse(detail(id, record));
  }

  /** Whether stored rows may predate the current record format; see `upgrade`. */
  needsUpgrade() {
    const stored = this.db
      .query<{ value: string }, [string]>("SELECT value FROM meta WHERE name = ?")
      .get(FORMAT_KEY);
    return stored?.value !== CURRENT_FORMAT;
  }

  /**
   * Rewrites rows from an older record format, keeping their revisions and dates, so an approval
   * survives the upgrade and no login gains access: one that had no agent access now asks, and one
   * that had it stays with the reviewer. The caller holds the transaction. Reads accept only the
   * current format, so a host that skips this fails closed.
   */
  upgrade() {
    const rows = this.db
      .query<{ id: string; nonce: Uint8Array; ciphertext: Uint8Array }, []>(
        "SELECT id, nonce, ciphertext FROM logins",
      )
      .all();
    for (const row of rows) {
      const stored: unknown = JSON.parse(this.cipher.open(loginAad(row.id), row).toString("utf8"));
      if (storedLoginSchema.safeParse(stored).success) continue;
      const { agentAccess, ...record } = storedLoginV1Schema.parse(stored);
      this.replace(
        row.id,
        storedLoginSchema.parse({ ...record, access: agentAccess ? "review" : "ask", version: 2 }),
      );
    }
    this.db
      .query(
        "INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      )
      .run(FORMAT_KEY, CURRENT_FORMAT);
  }

  private touched() {
    return { revision: this.randomUuid(), updatedAt: this.clock().toISOString() };
  }

  private find(id: string): StoredLogin | null {
    const row = this.db
      .query<{ nonce: Uint8Array; ciphertext: Uint8Array }, [string]>(
        "SELECT nonce, ciphertext FROM logins WHERE id = ?",
      )
      .get(id);
    return row ? this.decode(id, row) : null;
  }

  private require(id: string): StoredLogin {
    const record = this.find(id);
    if (!record) throw new LoginError("not_found");
    return record;
  }

  private all() {
    return this.db
      .query<{ id: string; nonce: Uint8Array; ciphertext: Uint8Array }, []>(
        "SELECT id, nonce, ciphertext FROM logins ORDER BY id",
      )
      .all()
      .map((row) => ({ id: row.id, record: this.decode(row.id, row) }));
  }

  private decode(id: string, row: { nonce: Uint8Array; ciphertext: Uint8Array }) {
    const plaintext = this.cipher.open(loginAad(id), row).toString("utf8");
    return storedLoginSchema.parse(JSON.parse(plaintext));
  }

  private insert(id: string, record: StoredLogin) {
    const sealed = this.cipher.seal(loginAad(id), Buffer.from(JSON.stringify(record), "utf8"));
    this.db
      .query(
        "INSERT INTO logins (id, nonce, ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, sealed.nonce, sealed.ciphertext, record.createdAt, record.updatedAt);
  }

  private replace(id: string, record: StoredLogin) {
    const sealed = this.cipher.seal(loginAad(id), Buffer.from(JSON.stringify(record), "utf8"));
    this.db
      .query("UPDATE logins SET nonce = ?, ciphertext = ?, updated_at = ? WHERE id = ?")
      .run(sealed.nonce, sealed.ciphertext, record.updatedAt, id);
  }
}

function assertRevision(actual: string, expected: string) {
  if (actual !== expected) throw new LoginError("conflict");
}

function summarize(id: string, record: StoredLogin) {
  return {
    access: record.access,
    id,
    name: record.name,
    primaryUri: record.uris[0]?.uri ?? null,
    revision: record.revision,
    updatedAt: record.updatedAt,
    username: record.username,
  };
}

function detail(id: string, record: StoredLogin) {
  return { ...summarize(id, record), uris: record.uris };
}

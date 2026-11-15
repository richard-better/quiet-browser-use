import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const SALT = Buffer.alloc(0);

export interface SealedValue {
  nonce: Uint8Array;
  /** The AES-256-GCM ciphertext with its 16-byte authentication tag appended. */
  ciphertext: Uint8Array;
}

/** Derives the AES-256 data key for a master key. */
export function deriveDataKey(masterKey: Uint8Array) {
  return Buffer.from(hkdfSync("sha256", masterKey, SALT, "quiet-vault-v1", KEY_BYTES));
}

/** A public, non-reversible fingerprint of a master key, stored to refuse a mismatched key. */
export function deriveKeyId(masterKey: Uint8Array) {
  const keyIdValue = hkdfSync("sha256", masterKey, SALT, "quiet-vault-v1:key-id", KEY_BYTES);
  return createHash("sha256").update(Buffer.from(keyIdValue)).digest("hex").slice(0, 16);
}

/** Additional authenticated data for a secret row; names the table and primary key. */
export const secretAad = (name: string) => `quiet-vault-v1:secrets:${name}`;
/** Additional authenticated data for a login row; names the table and primary key. */
export const loginAad = (id: string) => `quiet-vault-v1:logins:${id}`;

export function assertMasterKey(masterKey: Uint8Array) {
  if (masterKey.length !== KEY_BYTES)
    throw new Error(`Vault master key must be ${KEY_BYTES} bytes.`);
}

/**
 * AES-256-GCM over vault rows. The additional authenticated data names the row (table and primary
 * key), so a ciphertext copied to another row fails authentication.
 */
export class VaultCipher {
  private readonly key: Buffer;

  constructor(masterKey: Uint8Array) {
    assertMasterKey(masterKey);
    this.key = deriveDataKey(masterKey);
  }

  seal(aad: string, plaintext: Uint8Array): SealedValue {
    const nonce = randomBytes(NONCE_BYTES);
    return sealWith(this.key, nonce, aad, plaintext);
  }

  open(aad: string, sealed: SealedValue): Buffer {
    return openWith(this.key, aad, sealed);
  }
}

function sealWith(key: Buffer, nonce: Buffer, aad: string, plaintext: Uint8Array): SealedValue {
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext, nonce };
}

function openWith(key: Buffer, aad: string, sealed: SealedValue): Buffer {
  const { ciphertext, nonce } = sealed;
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES)
    throw new Error("Vault entry is malformed.");
  const body = ciphertext.subarray(0, ciphertext.length - TAG_BYTES);
  const tag = ciphertext.subarray(ciphertext.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error("Vault entry failed authentication.");
  }
}

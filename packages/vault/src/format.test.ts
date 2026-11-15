import { describe, expect, test } from "bun:test";
import { deriveKeyId, loginAad, secretAad, VaultCipher } from "./cipher";

// Values sealed by the vault at 1ff6443a5 under a fixed master key. A vault on disk holds rows
// like these, so the key id, the data key derivation, the cipher and the row labels must keep
// opening them: a change to any of them makes every stored secret and login unreadable. The
// schema, master key sources and login record shape are not covered here.
const masterKey = new Uint8Array(32).fill(7);
const hex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));
const sealedSecret = {
  nonce: hex("8e65390e030f3f83324d95c0"),
  ciphertext: hex("d145d3241cd1acbb89a24191ea42c6a71117255f59d07bf0281e596a609838"),
};
const sealedLogin = {
  nonce: hex("857c1b07487527380bf5b99f"),
  ciphertext: hex("9c28c893af82f43d4c80bc0a44442cb95a153f8421e4f4dbc3f93d3ee974"),
};

describe("key identification and ciphertext compatibility with stored vaults", () => {
  test("a master key has the key id the vault stored for it", () => {
    expect(deriveKeyId(masterKey)).toBe("0d57fb85767c0ccd");
  });

  test("rows sealed by an earlier release open with the same key and row labels", () => {
    const cipher = new VaultCipher(masterKey);
    expect(cipher.open(secretAad("known/secret"), sealedSecret).toString("utf8")).toBe(
      "known plaintext",
    );
    expect(cipher.open(loginAad("known-login"), sealedLogin).toString("utf8")).toBe(
      '{"known":true}',
    );
  });

  test("a row's label is part of its seal", () => {
    const cipher = new VaultCipher(masterKey);
    expect(() => cipher.open(loginAad("known/secret"), sealedSecret)).toThrow(
      "Vault entry failed authentication.",
    );
    expect(() => cipher.open(secretAad("known-login"), sealedLogin)).toThrow(
      "Vault entry failed authentication.",
    );
  });
});

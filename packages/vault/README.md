# @quietlabs/vault

The owner's built-in vault for the single Quiet binary. It replaces the Psono-backed credential
store and login controller.

## Entries

- `.`: the Bun vault (`Vault`, `ReadOnlyVault`, `VaultOptions`) and the master key sources
  (`fileMasterKey`, `keychainMasterKey`, `MasterKeySource`). Bun only.
- `./core`: the store over a host's opened `SqlDatabase` (`VaultStore`, `LoginStore`,
  `LoginError`). Runs in the personal-data Worker too.
- `./cipher`: the row cipher (`VaultCipher`) and its labels.
- `./login-contract`: the logins API's zod shapes, which the apps load.

- `Vault.open({ path, masterKey })` opens `vault.sqlite` (WAL). The data key is derived from the
  master key with HKDF-SHA256. A key id stored in `meta` refuses a different master key.
- Every value is AES-256-GCM sealed with a random 12-byte nonce. The additional authenticated data
  names the row (table and primary key), so a ciphertext copied to another row fails.
- `vault.get/put/delete/references` is the `{ get, put, delete, references }` credential store
  shape used by personal-data. `vault.logins` is a `LoginStore` with the controller's list, get,
  create, update, reveal, trash, restore and setAccess behaviour, plus `agentLogins()` and
  `agentPassword(id)` for the browser fill path.
- `Vault.openReadOnly({ path, masterKey })` opens an existing vault read-only (no schema or pragma
  statements, no file creation) and offers only `get` and `close`.

## Master key

- `keychainMasterKey({ service, account })` (macOS): a generic-password Keychain item, created on
  first use, readable after first unlock and only on this device. It is reached through `bun:ffi`
  on Security.framework and CoreFoundation. The `security` CLI fallback was not needed.
- `fileMasterKey(path)` (headless Linux): a 0600 file created exclusively on first use. Loading
  refuses a symlink (O_NOFOLLOW), a non-regular file, another mode, or a length other than 32.

## Scripts

- `mise exec -- bun test packages/vault`
- `mise exec -- bun run --cwd packages/vault check-types`

The Keychain test runs only on macOS, uses a unique service name, and deletes its item afterwards.

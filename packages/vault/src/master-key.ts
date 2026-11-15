import { constants } from "node:fs";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { dlopen, read, toArrayBuffer } from "bun:ffi";

/** The 32-byte root secret the vault derives its data key from. Created on first use. */
export interface MasterKeySource {
  load(): Promise<Uint8Array>;
}

const KEY_BYTES = 32;
const SECURITY_FRAMEWORK = "/System/Library/Frameworks/Security.framework/Security";
const CORE_FOUNDATION = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
const errSecItemNotFound = -25300;
const errSecDuplicateItem = -25299;

function randomKey() {
  return new Uint8Array(randomBytes(KEY_BYTES));
}

function assertKey(bytes: Uint8Array, source: string) {
  if (bytes.length !== KEY_BYTES)
    throw new Error(`${source} must hold exactly ${KEY_BYTES} bytes.`);
  return bytes;
}

/**
 * Reads an existing key file. The open refuses symlinks (O_NOFOLLOW) and never blocks on a FIFO
 * (O_NONBLOCK); the checks run on the opened descriptor, so they cannot race a path swap.
 */
async function readKeyFile(path: string) {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP")
      throw new Error("Vault master key path is a symlink; refusing to follow it.");
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Vault master key is not a regular file.");
    if ((info.mode & 0o777) !== 0o600)
      throw new Error("Vault master key file must have mode 0600.");
    if (info.size !== KEY_BYTES)
      throw new Error(`Vault master key file must be ${KEY_BYTES} bytes.`);
    const bytes = new Uint8Array(KEY_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, KEY_BYTES, 0);
    if (bytesRead !== KEY_BYTES) throw new Error("Vault master key file is truncated.");
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Creates a new key file exclusively with mode 0600; fails with EEXIST if one appeared. */
async function createKeyFile(path: string) {
  const key = randomKey();
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chmod(0o600);
    await handle.writeFile(key);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
  await handle.close();
  return key;
}

/** A 0600 key file under `path`, created on first load. */
export function fileMasterKey(path: string): MasterKeySource {
  return {
    async load() {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      try {
        return assertKey(await readKeyFile(path), "Vault master key file");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      try {
        return await createKeyFile(path);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST")
          return readKeyFile(path);
        throw error;
      }
    },
  };
}

type KeychainItem = { service: string; account: string };

/**
 * Loads the key from a macOS generic-password Keychain item, generating it when absent. Items are
 * readable only after first unlock and only on this device, and never sync.
 */
export function keychainMasterKey(item: KeychainItem): MasterKeySource {
  return {
    async load() {
      if (process.platform !== "darwin")
        throw new Error("Keychain master key is only available on macOS.");
      const keychain = loadSecurityFramework();
      const existing = keychain.read(item);
      if (existing) return assertKey(existing, "Keychain vault master key");
      const fresh = randomKey();
      const status = keychain.add(item, fresh);
      if (status === 0) return fresh;
      if (status !== errSecDuplicateItem) throw new Error(`Keychain add failed: ${status}.`);
      const raced = keychain.read(item);
      if (!raced) throw new Error("Keychain vault master key vanished during creation.");
      return assertKey(raced, "Keychain vault master key");
    },
  };
}

// Security.framework and CoreFoundation are reached through bun:ffi. The framework globals
// (kSec*, kCFBooleanTrue, the kCFType*CallBacks structs) are data symbols: their addresses come
// from dlsym on the framework handles, and CFStringRef values are read from those addresses.
// Addresses travel as plain numbers; bun's branded Pointer type is erased at this boundary.
type Address = number;

/** Views bun's symbol table through the interface that documents its signatures. */
function nativeSymbols<T>(
  symbols: Record<string, (...args: never[]) => number | bigint | null | void>,
): T {
  // SAFETY: The interface T lists exactly the symbols requested from the same dlopen definition,
  // with plain numbers in place of bun's branded Pointer type.
  return symbols as T;
}

interface CoreFoundationSymbols {
  CFDataCreate(allocator: null, bytes: Uint8Array, length: number): Address | null;
  CFDataGetBytePtr(data: Address): Address | null;
  CFDataGetLength(data: Address): bigint;
  CFDictionaryCreate(
    allocator: null,
    keys: BigUint64Array,
    values: BigUint64Array,
    count: number,
    keyCallbacks: Address,
    valueCallbacks: Address,
  ): Address | null;
  CFRelease(object: Address): void;
  CFStringCreateWithCString(allocator: null, value: string, encoding: number): Address | null;
}

interface SecuritySymbols {
  SecItemAdd(attributes: Address, result: null): number;
  SecItemCopyMatching(query: Address, result: BigUint64Array): number;
}

interface DynamicLoaderSymbols {
  dlopen(path: string, flags: number): Address | null;
  dlsym(handle: Address, name: string): Address | null;
}

const RTLD_NOW = 0x2;
const CF_UTF8 = 0x08000100;

let security: SecurityBinding | undefined;

function loadSecurityFramework() {
  security ??= bindSecurity();
  return security;
}

type SecurityBinding = ReturnType<typeof bindSecurity>;

function bindSecurity() {
  // Opened here rather than at import: libSystem.dylib exists only on macOS, and importing this
  // module must work everywhere the vault does.
  const loader = nativeSymbols<DynamicLoaderSymbols>(
    dlopen("libSystem.dylib", {
      dlopen: { args: ["cstring", "i32"], returns: "ptr" },
      dlsym: { args: ["ptr", "cstring"], returns: "ptr" },
    }).symbols,
  );
  const coreHandle = loader.dlopen(CORE_FOUNDATION, RTLD_NOW);
  const securityHandle = loader.dlopen(SECURITY_FRAMEWORK, RTLD_NOW);
  if (!coreHandle || !securityHandle) throw new Error("Security.framework is unavailable.");
  const core = nativeSymbols<CoreFoundationSymbols>(
    dlopen(CORE_FOUNDATION, {
      CFDataCreate: { args: ["ptr", "ptr", "i64"], returns: "ptr" },
      CFDataGetBytePtr: { args: ["ptr"], returns: "ptr" },
      CFDataGetLength: { args: ["ptr"], returns: "i64" },
      CFDictionaryCreate: { args: ["ptr", "ptr", "ptr", "i64", "ptr", "ptr"], returns: "ptr" },
      CFRelease: { args: ["ptr"], returns: "void" },
      CFStringCreateWithCString: { args: ["ptr", "cstring", "u32"], returns: "ptr" },
    }).symbols,
  );
  const sec = nativeSymbols<SecuritySymbols>(
    dlopen(SECURITY_FRAMEWORK, {
      SecItemAdd: { args: ["ptr", "ptr"], returns: "i32" },
      SecItemCopyMatching: { args: ["ptr", "ptr"], returns: "i32" },
    }).symbols,
  );

  const global = (handle: Address, name: string): Address => {
    const address = loader.dlsym(handle, name);
    if (!address) throw new Error(`Security symbol ${name} is unavailable.`);
    return address;
  };
  /** The value of a CFStringRef or CFBooleanRef global. */
  const constant = (handle: Address, name: string): Address =>
    Number(read.ptr(global(handle, name), 0));

  const kCFBooleanTrue = constant(coreHandle, "kCFBooleanTrue");
  const keyCallbacks = global(coreHandle, "kCFTypeDictionaryKeyCallBacks");
  const valueCallbacks = global(coreHandle, "kCFTypeDictionaryValueCallBacks");
  const kSecClass = constant(securityHandle, "kSecClass");
  const kSecClassGenericPassword = constant(securityHandle, "kSecClassGenericPassword");
  const kSecAttrService = constant(securityHandle, "kSecAttrService");
  const kSecAttrAccount = constant(securityHandle, "kSecAttrAccount");
  const kSecValueData = constant(securityHandle, "kSecValueData");
  const kSecReturnData = constant(securityHandle, "kSecReturnData");
  const kSecAttrAccessible = constant(securityHandle, "kSecAttrAccessible");
  const kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly = constant(
    securityHandle,
    "kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly",
  );

  /** Every CF object created for one call is released together once the call finishes. */
  function scope<T>(task: (owned: Address[]) => T): T {
    const owned: Address[] = [];
    try {
      return task(owned);
    } finally {
      for (const object of owned) core.CFRelease(object);
    }
  }
  function track(object: Address | null, label: string, owned: Address[]): Address {
    if (!object) throw new Error(`${label} failed.`);
    owned.push(object);
    return object;
  }
  function cfString(value: string, owned: Address[]) {
    return track(core.CFStringCreateWithCString(null, value, CF_UTF8), "CFStringCreate", owned);
  }
  function cfData(bytes: Uint8Array, owned: Address[]) {
    return track(core.CFDataCreate(null, bytes, bytes.length), "CFDataCreate", owned);
  }
  function dictionary(entries: [Address, Address][], owned: Address[]) {
    const keys = new BigUint64Array(entries.map(([key]) => BigInt(key)));
    const values = new BigUint64Array(entries.map(([, value]) => BigInt(value)));
    const dict = core.CFDictionaryCreate(
      null,
      keys,
      values,
      entries.length,
      keyCallbacks,
      valueCallbacks,
    );
    return track(dict, "CFDictionaryCreate", owned);
  }
  function itemEntries(item: KeychainItem, owned: Address[]): [Address, Address][] {
    return [
      [kSecClass, kSecClassGenericPassword],
      [kSecAttrService, cfString(item.service, owned)],
      [kSecAttrAccount, cfString(item.account, owned)],
    ];
  }

  return {
    read(item: KeychainItem): Uint8Array | null {
      return scope((owned) => {
        const query = dictionary(
          [...itemEntries(item, owned), [kSecReturnData, kCFBooleanTrue]],
          owned,
        );
        const out = new BigUint64Array(1);
        const status = sec.SecItemCopyMatching(query, out);
        if (status === errSecItemNotFound) return null;
        if (status !== 0) throw new Error(`Keychain read failed: ${status}.`);
        const data = Number(out[0]);
        if (!data) throw new Error("Keychain returned no data.");
        owned.push(data);
        const length = Number(core.CFDataGetLength(data));
        const bytes = core.CFDataGetBytePtr(data);
        if (!bytes) throw new Error("Keychain data is unreadable.");
        return new Uint8Array(toArrayBuffer(bytes, 0, length)).slice();
      });
    },
    add(item: KeychainItem, key: Uint8Array): number {
      return scope((owned) => {
        const attributes = dictionary(
          [
            ...itemEntries(item, owned),
            [kSecValueData, cfData(key, owned)],
            [kSecAttrAccessible, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly],
          ],
          owned,
        );
        return sec.SecItemAdd(attributes, null);
      });
    },
  };
}

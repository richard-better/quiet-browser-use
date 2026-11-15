import { privateSQLiteSnapshot } from "@quietlabs/development-support/sqlite-snapshot";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { inspect } from "node:util";
import { resolveStateDirectory } from "@quietlabs/dev-session";
import { fileMasterKey, Vault } from "@quietlabs/vault";
import { z } from "zod";

/** Where the owner's instance keeps provider keys: `PROVIDER_KEY_PREFIX` plus the provider id. */
const PROVIDER_KEY_PREFIX = "integration-key:";
const CODEX_OAUTH_NAME = "codex-oauth";
/** A provider key as the vault stores it (`integrations/keys.ts` in personal-data). */
const storedProviderKey = z.object({ apiKey: z.string().min(1) });

const ownerConfig = z.object({ vault: z.object({ masterKey: z.enum(["keychain", "file"]) }) });

/**
 * A secret that cannot be printed or serialized by accident. It has no `toString` of its own,
 * serializes as a placeholder and hides itself from `util.inspect`; the value comes out only
 * through `reveal`.
 */
export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal() {
    return this.#value;
  }
  toJSON() {
    return "[redacted]";
  }
  [inspect.custom]() {
    return "Secret([redacted])";
  }
}

export type OwnerKey = {
  secret: Secret;
  /** What the run manifest records instead of the value. */
  source: "owner-instance";
  /** A line the runner prints once: what was read and from where. Never contains the value. */
  notice: string;
};

export class OwnerKeyError extends Error {}

const PREFIX_LENGTH = 12;

/**
 * Reads the owner's Anthropic key from the owner's instance, read-only. The instance is never
 * written to: the vault files are copied into a private temporary directory and the copy is
 * opened, because a read-only SQLite connection to a WAL database cannot open without its
 * `-shm` file and would otherwise have to create one next to the owner's data. Only the private
 * copy is ever written.
 */
export function readOwnerAnthropicKey(options: { stateDirectory?: string } = {}) {
  return readOwnerProviderKey("anthropic", "Anthropic key", options);
}

/** Reads the API key the owner connected for a provider (`anthropic`, `typesafe-ai`), read-only. */
export async function readOwnerProviderKey(
  id: string,
  label: string,
  options: { stateDirectory?: string } = {},
): Promise<OwnerKey> {
  const stored = await readOwnerSecret(`${PROVIDER_KEY_PREFIX}${id}`, label, options);
  const parsed = z
    .string()
    .transform((text, context) => {
      try {
        return z.json().parse(JSON.parse(text));
      } catch {
        context.addIssue({ code: "custom", message: "not JSON" });
        return z.NEVER;
      }
    })
    .pipe(storedProviderKey)
    .safeParse(stored.secret.reveal());
  if (!parsed.success) throw new OwnerKeyError(`The stored ${label} is not a provider key.`);
  return { ...stored, secret: new Secret(parsed.data.apiKey) };
}

/** Reads the owner's Codex sign-in JSON, read-only, for Codex simulator and judge models. */
export function readOwnerCodexOAuth(options: { stateDirectory?: string } = {}) {
  return readOwnerSecret(CODEX_OAUTH_NAME, "Codex sign-in", options);
}

async function readOwnerSecret(
  name: string,
  label: string,
  options: { stateDirectory?: string },
): Promise<OwnerKey> {
  const key = await readStoredOwnerSecret(name, label, options);
  if (!key)
    throw new OwnerKeyError(
      `The instance at ${options.stateDirectory ?? resolveStateDirectory()} has no ${label} stored.`,
    );
  return key;
}

/**
 * Reads one named secret from the owner's instance, read-only, as the readers above do;
 * undefined when the instance has none stored under that name.
 */
export async function readStoredOwnerSecret(
  name: string,
  label: string,
  options: { stateDirectory?: string } = {},
): Promise<OwnerKey | undefined> {
  const state = options.stateDirectory ?? resolveStateDirectory();
  let mode: "keychain" | "file";
  try {
    mode = ownerConfig.parse(JSON.parse(await readFile(join(state, "config.json"), "utf8"))).vault
      .masterKey;
  } catch (cause) {
    throw new OwnerKeyError(`No readable Quiet installation at ${state}.`, { cause });
  }
  if (mode === "keychain")
    throw new OwnerKeyError(
      `The instance at ${state} keeps its vault master key in the Keychain. The Keychain item trusts the signed executable, so reading it here would prompt or need a signing change. Move the instance to a key file or inject the key another way.`,
    );
  const keyFile = join(state, "vault.key");
  const vaultFile = join(state, "personal-data", "vault.sqlite");
  // `fileMasterKey` creates a missing key, which must never happen in the owner's directory.
  for (const path of [keyFile, vaultFile]) {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile()) throw new OwnerKeyError(`Expected ${path} to be an existing file.`);
  }
  const masterKey = await fileMasterKey(keyFile).load();
  const snapshot = privateSQLiteSnapshot("owner-vault", vaultFile);
  let success = false;
  try {
    const reader = Vault.openReadOnly({ path: snapshot.path, masterKey });
    try {
      const value = await reader.get(name);
      success = true;
      if (!value) return undefined;
      return {
        secret: new Secret(value),
        source: "owner-instance",
        notice: `Read the ${label} read-only from the Quiet instance at ${state} (${name}).`,
      };
    } finally {
      reader.close();
    }
  } finally {
    snapshot.close(success);
  }
}

/** The strings that identify a secret in output: the whole value and its first 12 characters. */
function needles(secret: Secret) {
  const value = secret.reveal();
  return [...new Set([value, value.slice(0, PREFIX_LENGTH)])].filter((needle) => needle.length > 0);
}

/** Replaces the secret and any 12-character prefix of it. Every file the runner writes goes here. */
export function redact(text: string, secret: Secret) {
  let result = text;
  for (const needle of needles(secret)) result = result.split(needle).join("[redacted]");
  return result;
}

/** Relative paths of files under `directory` that contain the secret or its 12-character prefix. */
export async function findLeaks(directory: string, secret: Secret) {
  const found: string[] = [];
  const bytes = needles(secret).map((needle) => Buffer.from(needle));
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const content = await readFile(path);
        if (bytes.some((needle) => content.includes(needle))) found.push(relative(directory, path));
      }
    }
  };
  await walk(directory);
  return found.sort();
}

/** Fails the run when the secret appears anywhere under the directories. Names files, not values. */
export async function assertNoLeaks(directories: string[], secret: Secret) {
  const leaks: string[] = [];
  for (const directory of directories)
    for (const file of await findLeaks(directory, secret)) leaks.push(join(directory, file));
  if (leaks.length > 0)
    throw new OwnerKeyError(`The Anthropic key appears in: ${leaks.join(", ")}`);
}

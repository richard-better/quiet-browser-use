import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileMasterKey, Vault } from "@quietlabs/vault";
import { readOwnerAnthropicKey, readOwnerProviderKey } from "./owner-key";

/** An installation whose vault holds `secrets` the way personal-data stores them. */
async function installation(secrets: Record<string, string>) {
  const state = await mkdtemp(join(tmpdir(), "owner-key-test-"));
  await writeFile(join(state, "config.json"), JSON.stringify({ vault: { masterKey: "file" } }));
  const masterKey = await fileMasterKey(join(state, "vault.key")).load();
  const vault = await Vault.open({ path: join(state, "personal-data", "vault.sqlite"), masterKey });
  for (const [name, value] of Object.entries(secrets)) await vault.put(name, value);
  vault.close();
  return state;
}

test("returns the API key of a connected provider, not the stored record around it", async () => {
  const state = await installation({
    "integration-key:anthropic": JSON.stringify({ apiKey: "sk-ant-owner", updatedAt: 1 }),
    "integration-key:typesafe-ai": JSON.stringify({ apiKey: "ts-owner", updatedAt: 2 }),
  });
  try {
    expect((await readOwnerAnthropicKey({ stateDirectory: state })).secret.reveal()).toBe(
      "sk-ant-owner",
    );
    const typesafe = await readOwnerProviderKey("typesafe-ai", "TypeSafe key", {
      stateDirectory: state,
    });
    expect(typesafe.secret.reveal()).toBe("ts-owner");
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("names the provider when its key is missing", async () => {
  const state = await installation({});
  try {
    await expect(
      readOwnerProviderKey("typesafe-ai", "TypeSafe key", { stateDirectory: state }),
    ).rejects.toThrow("has no TypeSafe key stored");
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

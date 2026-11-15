import { afterEach, describe, expect, test } from "@quietlabs/development-support/settled-test";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LoginError } from "./logins";
import { Vault } from "./vault";

const directories: string[] = [];
const vaults: Vault[] = [];

async function openLogins() {
  const directory = await mkdtemp(join(tmpdir(), "vault-logins-"));
  directories.push(directory);
  const vault = await Vault.open({
    path: join(directory, "vault.sqlite"),
    masterKey: randomBytes(32),
  });
  vaults.push(vault);
  return { logins: vault.logins };
}

afterEach(async () => {
  for (const vault of vaults.splice(0)) vault.close();
  for (const directory of directories.splice(0))
    await rm(directory, { force: true, recursive: true });
});

describe("LoginStore", () => {
  test("creates, lists, reveals, updates, and detects revision conflicts", async () => {
    const { logins } = await openLogins();
    const created = await logins.create({
      name: "Quiet Mail",
      password: "local-only-password",
      uris: [{ uri: "https://mail.example.test" }],
      username: "owner@example.test",
    });
    expect(created).toMatchObject({
      access: "ask",
      name: "Quiet Mail",
      primaryUri: "https://mail.example.test",
      uris: [{ uri: "https://mail.example.test" }],
    });
    expect(created).not.toHaveProperty("password");

    expect(await logins.list("mail.example")).toMatchObject({
      logins: [{ access: "ask", id: created.id, name: "Quiet Mail" }],
    });
    expect((await logins.list("nothing-matches")).logins).toEqual([]);
    expect(await logins.reveal(created.id)).toEqual({ password: "local-only-password" });

    const updated = await logins.update({
      credentialId: created.id,
      password: "rotated-local-password",
      revision: created.revision,
    });
    expect(updated.revision).not.toBe(created.revision);
    expect(await logins.reveal(created.id)).toEqual({ password: "rotated-local-password" });
    await expect(
      logins.update({ credentialId: created.id, name: "Stale", revision: created.revision }),
    ).rejects.toEqual(new LoginError("conflict"));
  });

  test("sets the access level, and a trashed login comes back asking the owner", async () => {
    const { logins } = await openLogins();
    const created = await logins.create({
      name: "Quiet Mail",
      password: "pw",
      uris: [{ uri: "https://mail.example.test" }],
      username: "owner",
    });
    const always = await logins.setAccess(created.id, created.revision, "always");
    expect(always.access).toBe("always");
    await expect(logins.setAccess(created.id, created.revision, "ask")).rejects.toEqual(
      new LoginError("conflict"),
    );

    await logins.trash(created.id, always.revision);
    expect(await logins.agentLogins()).toEqual([]);
    expect((await logins.list()).logins).toEqual([]);

    await logins.restore(created.id);
    expect((await logins.get(created.id)).access).toBe("ask");
  });

  test("an edit changes the access level with its other fields, or not at all", async () => {
    const { logins } = await openLogins();
    const created = await logins.create({
      name: "Shop",
      password: "shop-pw",
      uris: [{ uri: "https://shop.example.test" }],
      username: "owner",
    });
    const edited = await logins.update({
      access: "always",
      credentialId: created.id,
      name: "Shop renamed",
      revision: created.revision,
    });
    expect(edited).toMatchObject({ access: "always", name: "Shop renamed" });
    await expect(
      logins.update({ access: "ask", credentialId: created.id, revision: created.revision }),
    ).rejects.toEqual(new LoginError("conflict"));
    expect((await logins.get(created.id)).access).toBe("always");
  });

  test("agents see a login at every access level, with all its sites and no password", async () => {
    const { logins } = await openLogins();
    const created = await logins.create({
      name: "Shop",
      password: "shop-pw",
      uris: [{ uri: "https://shop.example.test" }, { uri: "https://www.shop.example.test" }],
      username: "owner",
    });
    expect(await logins.agentLogins()).toEqual([
      expect.objectContaining({ access: "ask", id: created.id, uris: created.uris }),
    ]);
    expect(JSON.stringify(await logins.agentLogins())).not.toContain("shop-pw");
  });

  test("reads a password only at the approved revision of an untrashed login", async () => {
    const { logins } = await openLogins();
    const created = await logins.create({
      name: "Plain",
      password: "plain-pw",
      uris: [{ uri: "https://plain.example.test" }],
      username: "owner",
    });
    expect(await logins.agentPassword(created.id, created.revision)).toBe("plain-pw");
    expect(await logins.agentPassword("99999999-9999-4999-8999-999999999999", "r")).toBeNull();

    const changed = await logins.update({
      credentialId: created.id,
      password: "new-pw",
      revision: created.revision,
    });
    await expect(logins.agentPassword(created.id, created.revision)).rejects.toEqual(
      new LoginError("conflict"),
    );
    expect(await logins.agentPassword(created.id, changed.revision)).toBe("new-pw");

    await logins.trash(created.id, changed.revision);
    const trashed = await logins.get(created.id);
    expect(await logins.agentPassword(created.id, trashed.revision)).toBeNull();
  });

  test("reports missing logins as not_found", async () => {
    const { logins } = await openLogins();
    await expect(logins.get("missing-login")).rejects.toEqual(new LoginError("not_found"));
    await expect(logins.reveal("missing-login")).rejects.toEqual(new LoginError("not_found"));
  });

  test("refuses to trash against a stale revision", async () => {
    const { logins } = await openLogins();
    const created = await logins.create({
      name: "Stale",
      password: "pw",
      uris: [{ uri: "https://stale.example.test" }],
      username: "owner",
    });
    await expect(logins.trash(created.id, "stale-revision")).rejects.toEqual(
      new LoginError("conflict"),
    );
    expect((await logins.list()).logins).toHaveLength(1);
  });
});

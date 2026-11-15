import assert from "node:assert/strict";
import { test } from "node:test";
import { grantedBrowserCredentials } from "./credentials";

test("revocation while a secret read is pending prevents credential delivery", async () => {
  let allowed = true;
  const origin = "https://example.test";
  const id = "f180f051-64e6-457e-96a2-5321ef5ee289";
  const metadata = {
    access: "review" as const,
    credentialId: id,
    revision: "r1",
    name: "Work",
    username: "work",
    uris: [{ uri: origin }],
  };
  const source = {
    async list() {
      return allowed ? [metadata] : [];
    },
    async read() {
      allowed = false;
      return { ...metadata, password: "synthetic-only" };
    },
  };
  const credentials = grantedBrowserCredentials(() => (allowed ? source : undefined));
  assert.equal((await credentials.list("task", "owner", origin)).length, 1);
  await assert.rejects(credentials.read("task", "owner", origin, id, "r1"), /denied/);
});

test("a changed account behind a discovered credential is rejected", async () => {
  const origin = "https://example.test";
  const id = "f180f051-64e6-457e-96a2-5321ef5ee289";
  const metadata = {
    access: "review" as const,
    credentialId: id,
    revision: "r1",
    name: "Work",
    username: "work",
    uris: [{ uri: origin }],
  };
  const credentials = grantedBrowserCredentials(() => ({
    async list() {
      return [metadata];
    },
    async read() {
      return { ...metadata, username: "personal", password: "synthetic-only" };
    },
  }));
  await assert.rejects(credentials.read("task", "owner", origin, id, "r1"), /changed/);
});

test("credential grants and destination are rechecked after discovery", async () => {
  const origin = "https://example.test";
  const id = crypto.randomUUID();
  let granted = true;
  let destination = origin;
  let reads = 0;
  const credentials = grantedBrowserCredentials((task, identity) =>
    task === "allowed" && identity === "owner" && granted
      ? {
          async list() {
            return [
              {
                access: "review" as const,
                credentialId: id,
                revision: "r1",
                name: "Work",
                username: "user",
                uris: [{ uri: origin }],
              },
            ];
          },
          async read() {
            reads++;
            return {
              name: "Work",
              username: "user",
              password: "synthetic",
              uris: [{ uri: destination }],
            };
          },
        }
      : undefined,
  );
  assert.deepEqual(await credentials.list("allowed", "owner", origin), [
    { id, label: "Work", username: "user", access: "review", revision: "r1" },
  ]);
  assert.deepEqual(await credentials.list("other", "owner", origin), []);
  assert.deepEqual(await credentials.list("allowed", "temporary", origin), []);
  assert.deepEqual(await credentials.list("allowed", "owner", "https://other.test"), []);
  granted = false;
  await assert.rejects(credentials.read("allowed", "owner", origin, id, "r1"));
  assert.equal(reads, 0);
  granted = true;
  destination = "https://changed.test";
  await assert.rejects(credentials.read("allowed", "owner", origin, id, "r1"));
});

const listedLogin = (uris: string[], revision = "r1") => ({
  access: "ask" as const,
  credentialId: "00000000-0000-4000-8000-000000000001",
  revision,
  name: "Vinted",
  username: "owner",
  uris: uris.map((uri) => ({ uri })),
});
const sourceOf = (login: ReturnType<typeof listedLogin>) =>
  grantedBrowserCredentials(() => ({
    async list() {
      return [login];
    },
    async read() {
      return { name: login.name, username: login.username, uris: login.uris, password: "pw" };
    },
  }));

test("every site a login lists can fill, and agents see its access level", async () => {
  const credentials = sourceOf(listedLogin(["https://vinted.hu", "https://www.vinted.hu"]));
  const listed = await credentials.list("task", "agent", "https://www.vinted.hu");
  assert.deepEqual(
    listed.map(({ access, revision }) => ({ access, revision })),
    [{ access: "ask", revision: "r1" }],
  );
});

test("a login saved for another address of the site is reported, and never fills there", async () => {
  const credentials = sourceOf(listedLogin(["https://vinted.hu"]));
  const here = "https://www.vinted.hu";
  assert.deepEqual(await credentials.list("task", "agent", here), []);
  assert.deepEqual(await credentials.nearby?.("task", "agent", here), [
    {
      id: "00000000-0000-4000-8000-000000000001",
      label: "Vinted",
      savedFor: "https://vinted.hu",
    },
  ]);
  await assert.rejects(
    credentials.read("task", "agent", here, "00000000-0000-4000-8000-000000000001", "r1"),
    /denied/,
  );
});

test("only an exact www pair on https counts as nearby", async () => {
  for (const [saved, here] of [
    ["http://vinted.hu", "http://www.vinted.hu"],
    ["https://vinted.hu", "https://shop.vinted.hu"],
    ["https://vinted.hu", "https://vinted.com"],
    ["https://evil-vinted.hu", "https://www.vinted.hu"],
  ] as const)
    assert.deepEqual(await sourceOf(listedLogin([saved])).nearby?.("task", "agent", here), []);
});

test("a password is read only at the revision the fill was approved for", async () => {
  const credentials = sourceOf(listedLogin(["https://vinted.hu"], "r2"));
  await assert.rejects(
    credentials.read(
      "task",
      "agent",
      "https://vinted.hu",
      "00000000-0000-4000-8000-000000000001",
      "r1",
    ),
    /denied/,
  );
});

import { browserArtifactTransferSchema } from "./artifact-transfer";
import assert from "node:assert/strict";
import { z } from "zod";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserModule } from "../module";
import { BrowserServiceClient } from "@quietlabs/browser-contract/client";
import { createBrowserHost } from "../testing/http-host";
import { testSessions } from "../testing/sessions";

test("host authenticates ordinary run admission on loopback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-browser-host-"));
  const module = new BrowserModule({
    sessions: testSessions({
      temporaryContext: async () => {
        throw new Error("Browser launch is not expected for admission.");
      },
    }),
    credentials: {
      list: async () => [],
      read: async () => {
        throw new Error("No credentials granted.");
      },
    },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "temporary-host-test-token-0123456789abcdef";
  const host = await createBrowserHost({
    module,
    token,
    identities: () => ["temporary", "agent"],
  });
  const post = (
    path: string,
    body: { sessionId: string; runId: string },
    authorization = `Bearer ${token}`,
  ) =>
    fetch(new URL(path, host.origin), {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const admission = { sessionId: "session", runId: "run" };
    assert.equal((await post("/runs", admission, "")).status, 401);
    assert.equal((await post("/runs", admission, "Bearer incorrect")).status, 401);
    const admitted = await post("/runs", admission);
    assert.equal(admitted.status, 200);
    assert.equal(new URL(host.origin).hostname, "127.0.0.1");
  } finally {
    await host.close();
    await module.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a client learns which identities its run may use, and opening as another is refused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-browser-identities-"));
  const module = new BrowserModule({
    sessions: testSessions({
      temporaryContext: async () => {
        throw new Error("This test launches no browser.");
      },
    }),
    credentials: {
      list: async () => [],
      read: async () => {
        throw new Error("No credentials granted.");
      },
    },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "identities-host-test-token-0123456789abcdef";
  const host = await createBrowserHost({
    module,
    token,
    identities: (sessionId) => (sessionId === "benchmark" ? ["temporary"] : ["temporary", "agent"]),
  });
  try {
    const client = new BrowserServiceClient(host.origin, token);
    const benchmark = client.capability("benchmark", "run");
    assert.deepEqual(await benchmark.identities(), ["temporary"]);
    const refused = await benchmark.execute("browser_open", {
      url: "http://127.0.0.1:1/",
      identity: "agent",
    });
    assert.deepEqual(
      { status: refused.status, message: refused.message },
      { status: "failed", message: "This task is not authorized for that identity." },
    );
    assert.deepEqual(await client.capability("conversation", "run").identities(), [
      "temporary",
      "agent",
    ]);
  } finally {
    await host.close();
    await module.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("artifact transfers attest producer ownership, kind and bytes through finish and discard", async () => {
  const directory = await mkdtemp(join(tmpdir(), "browser-artifact-transfer-"));
  const module = new BrowserModule({
    sessions: testSessions({
      temporaryContext: async () => {
        throw new Error("No browser required for uploaded artifacts.");
      },
    }),
    credentials: {
      list: async () => [],
      read: async () => {
        throw new Error("No credentials.");
      },
    },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "synthetic-browser-transfer-token-0123456789";
  const host = await createBrowserHost({ module, token, identities: () => ["owner"] });
  const post = (path: string, body: { sessionId: string; runId?: string }) =>
    fetch(new URL(path, host.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const admission = await post("/runs", {
      sessionId: "owner-session",
      runId: "synthetic-transfer",
    });
    const { id } = z.object({ id: z.uuid() }).parse(await admission.json());
    const artifact = await module.importArtifact(id, {
      id: crypto.randomUUID(),
      name: "download.har",
      bytes: Buffer.from("ordinary owner download\n"),
    });
    const path = `/runs/${id}/artifacts/${artifact.id}`;
    const read = async () => {
      const response = await post(path, { sessionId: "owner-session" });
      assert.equal(response.status, 200);
      const transfer = browserArtifactTransferSchema.parse(await response.json());
      assert.deepEqual(transfer.artifact, {
        id: artifact.id,
        kind: "download",
        size: artifact.size,
      });
      assert.equal(transfer.evidenceRevoked, false);
      assert.equal(Buffer.from(transfer.data, "base64").toString(), "ordinary owner download\n");
    };
    await read();
    assert.equal((await post(path, { sessionId: "other-session" })).status, 404);
    assert.equal((await post(`/runs/${id}/finish`, { sessionId: "owner-session" })).status, 200);
    await read();
    assert.equal((await post(`/runs/${id}/discard`, { sessionId: "owner-session" })).status, 200);
    assert.equal((await post(path, { sessionId: "owner-session" })).status, 404);
  } finally {
    await host.close();
    await module.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("discard replies only after the run's in-flight tool request has returned", async () => {
  const directory = await mkdtemp(join(tmpdir(), "browser-discard-join-"));
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const module = new BrowserModule({
    sessions: testSessions({
      temporaryContext: async () => {
        entered.resolve();
        await gate.promise;
        throw new Error("This test launches no browser.");
      },
    }),
    credentials: {
      list: async () => [],
      read: async () => {
        throw new Error("No credentials.");
      },
    },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  const token = "synthetic-browser-discard-token-0123456789";
  const host = await createBrowserHost({ module, token, identities: () => ["temporary"] });
  const post = (
    path: string,
    body: { sessionId: string; runId?: string; name?: string; input?: { url: string } },
  ) =>
    fetch(new URL(path, host.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const admission = await post("/runs", { sessionId: "session", runId: "run" });
    const { id } = z.object({ id: z.uuid() }).parse(await admission.json());
    const replies: string[] = [];
    const tool = post(`/runs/${id}/tools`, {
      sessionId: "session",
      name: "browser_open",
      input: { url: "https://example.com/" },
    }).then(async (response) => {
      await response.arrayBuffer();
      replies.push("tool");
    });
    await entered.promise;
    const discard = post(`/runs/${id}/discard`, { sessionId: "session" }).then(async (response) => {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { discarded: true });
      replies.push("discard");
    });
    // Without the join, disposal finishes and replies while the tool is still opening its tab.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
      (await post(`/runs/${id}/live-tabs`, { sessionId: "session" })).status,
      404,
      "A run being discarded admits no further requests.",
    );
    gate.resolve();
    await Promise.all([tool, discard]);
    assert.deepEqual(replies, ["tool", "discard"]);
  } finally {
    gate.resolve();
    await host.close();
    await module.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a run whose disposal failed admits no request until a discard succeeds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "browser-discard-retry-"));
  const module = new BrowserModule({
    sessions: testSessions({
      temporaryContext: async () => {
        throw new Error("This test launches no browser.");
      },
    }),
    credentials: {
      list: async () => [],
      read: async () => {
        throw new Error("No credentials.");
      },
    },
    artifactDirectory: directory,
    onHandoff: async () => {},
  });
  // The first disposal fails, as one does when the browser host cannot close the run's contexts.
  const dispose = module.dispose.bind(module);
  let disposals = 0;
  module.dispose = async (taskId) => {
    if (disposals++ === 0) throw new Error("The browser did not close.");
    await dispose(taskId);
  };
  const token = "synthetic-browser-discard-retry-token-0123";
  const host = await createBrowserHost({ module, token, identities: () => ["temporary"] });
  const post = (path: string, body: { sessionId: string; runId?: string }) =>
    fetch(new URL(path, host.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const admission = { sessionId: "session", runId: "run" };
    const { id } = z.object({ id: z.uuid() }).parse(await (await post("/runs", admission)).json());
    assert.equal((await post(`/runs/${id}/discard`, { sessionId: "session" })).status, 400);
    // Its stop signal stays aborted, so operations that ignore it would act on a half-closed run.
    assert.equal((await post(`/runs/${id}/live-tabs`, { sessionId: "session" })).status, 404);
    assert.equal((await post("/runs", admission)).status, 400, "Nor is it admitted again.");
    // A discard can still find it and try again.
    const lookup = await post("/runs/lookup", admission);
    assert.deepEqual(await lookup.json(), { id, identities: ["temporary"] });
    assert.equal((await post(`/runs/${id}/discard`, { sessionId: "session" })).status, 200);
    assert.equal((await post(`/runs/${id}/live-tabs`, { sessionId: "session" })).status, 404);
  } finally {
    await host.close();
    await module.close();
    await rm(directory, { recursive: true, force: true });
  }
});

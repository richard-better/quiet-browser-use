import { paymentFillRequestSchema } from "../service/credential-operation";
import { Database } from "bun:sqlite";
import { expect, test } from "@quietlabs/development-support/settled-test";
import type { CloudflareSqlStorage } from "@quietlabs/cloudflare/sql";
import { z } from "zod";
import { CloudflareBrowserHost, type CloudflareBrowserContainer } from "./host";
import recorded from "../testing/artifact-transfer-v2.json" with { type: "json" };
import { browserArtifactTransferSchema } from "../service/artifact-transfer";

/** workerd's SQL cursor: iterable, with `toArray()`. */
function cursor<Row>(rows: Row[]) {
  return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
}

const evidence = browserArtifactTransferSchema.parse(recorded.evidence);
const download = browserArtifactTransferSchema.parse(recorded.download);
const owner = {
  ownerId: "synthetic-browser-owner",
  databaseID: "00000000-0000-4000-8000-000000000001",
};
const provisioning = "00000000-0000-4000-8000-000000000002";
const generation = "00000000-0000-4000-8000-000000000003";
const run = "00000000-0000-4000-8000-000000000004";
const card = {
  sessionId: "session",
  tab: "payment-tab",
  expectedOrigin: "https://checkout.test",
  credential: {
    type: "card",
    number: "4242424242424242",
    cvc: "123",
    exp_month: 12,
    exp_year: 2029,
  },
};
const transfers = new Map([
  [evidence.artifact.id, evidence],
  [download.artifact.id, download],
]);

function barrier() {
  return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
}

/** Real SQLite transactions/values behind the DO cursor shape; HTTP packets above are recorded. */
async function fixture(
  options: {
    database?: Database;
    objects?: Map<string, Uint8Array>;
    credential?: "ok" | "refused" | "lost";
    discard?: "lost-before" | "lost-after" | "refused";
  } = {},
) {
  const database = options.database ?? new Database(":memory:");
  const objects = options.objects ?? new Map<string, Uint8Array>();
  const calls: string[] = [];
  const jobs: Promise<unknown>[] = [];
  let running = true;
  let producerDisposed = false;
  let discardCalls = 0;
  let getGate: { id: string; gate: ReturnType<typeof barrier> } | undefined;
  let putGate: { id: string; gate: ReturnType<typeof barrier> } | undefined;
  let deleteFails = false;
  let altered:
    | ((
        value: z.infer<typeof browserArtifactTransferSchema>,
      ) => z.infer<typeof browserArtifactTransferSchema>)
    | undefined;
  const storage: CloudflareSqlStorage & {
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    deleteAll(): Promise<void>;
  } = {
    sql: {
      exec(sql, ...bindings) {
        const values = bindings.map((value) => {
          if (value instanceof ArrayBuffer) return new Uint8Array(value);
          if (ArrayBuffer.isView(value))
            return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          return value;
        });
        if (!/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
          database.run(sql, values);
          return cursor([]);
        }
        const rows = database
          .query(sql)
          .all(...values)
          .map((row) =>
            Object.fromEntries(
              Object.entries(z.record(z.string(), z.unknown()).parse(row)).map(([key, value]) => [
                key,
                value instanceof Uint8Array ? value.slice().buffer : value,
              ]),
            ),
          );
        return cursor(rows);
      },
    },
    transactionSync: (callback) => database.transaction(callback)(),
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    deleteAll: async () => {},
  };
  const machine: CloudflareBrowserContainer = {
    get running() {
      return running;
    },
    start: () => {
      throw new Error("Retained artifact reads must not boot a container.");
    },
    destroy: async () => {
      running = false;
    },
    setInactivityTimeout: async () => {},
    monitor: () => new Promise(() => {}),
    interceptOutboundHttp: async () => {},
    getTcpPort: () => ({
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        calls.push(path);
        if (path === "/healthz") return Response.json({ boot: "1" });
        if (path === "/runs") return Response.json({ id: run, identities: ["temporary"] });
        if (path.endsWith("/finish")) return Response.json({ finished: true });
        if (path.endsWith("/discard")) {
          discardCalls++;
          if (discardCalls === 1 && options.discard === "lost-before")
            throw new Error("Synthetic discard lost before delivery.");
          if (discardCalls === 1 && options.discard === "refused")
            return Response.json({ error: "Synthetic disposal refused." }, { status: 503 });
          if (producerDisposed)
            return Response.json({ error: "Run unavailable." }, { status: 404 });
          producerDisposed = true;
          if (discardCalls === 1 && options.discard === "lost-after")
            throw new Error("Synthetic discard acknowledgment lost.");
          return Response.json({ discarded: true });
        }
        if (producerDisposed) return Response.json({ error: "Run unavailable." }, { status: 404 });
        if (path.includes("/artifacts/")) {
          const packet = transfers.get(path.split("/").at(-1)!);
          return packet
            ? Response.json(altered ? altered(structuredClone(packet)) : packet)
            : Response.json({ error: "Artifact is not owned by this task." }, { status: 400 });
        }
        const body = z
          .record(z.string(), z.json())
          .parse(
            input instanceof Request
              ? await input.json()
              : JSON.parse(z.string().parse(init?.body)),
          );
        if (path.endsWith("/fill-payment-credential") || body.name === "browser_fill_login") {
          if (
            path.endsWith("/fill-payment-credential") &&
            !paymentFillRequestSchema.safeParse(body).success
          )
            return Response.json({ error: "Invalid payment credential." }, { status: 400 });
          if (options.credential === "lost") throw new Error("Synthetic lost credential response.");
          if (options.credential === "refused")
            return Response.json({ error: "Authentication destination changed." }, { status: 400 });
          return Response.json(
            path.endsWith("/tools")
              ? { status: "succeeded", signedInAs: "work-account" }
              : { completed: true },
          );
        }
        if (path.endsWith("/tools"))
          return Response.json(
            body.name === "browser_tabs" ? recorded.downloadToolsResult : recorded.result,
          );
        return new Response(null, { status: 404 });
      },
    }),
  };
  const state = {
    id: { toString: () => JSON.stringify([owner.ownerId, owner.databaseID]) },
    storage,
    container: machine,
    waitUntil: (job: Promise<unknown>) => {
      jobs.push(job);
    },
  };
  const environment = {
    BROWSER: { idFromName: () => state.id },
    OUTPUT_BUCKET: {
      get: async (key: string) => {
        if (getGate && key.endsWith("/" + getGate.id)) {
          const gate = getGate;
          getGate = undefined;
          gate.gate.entered.resolve();
          await gate.gate.release.promise;
        }
        const value = objects.get(key);
        return value ? { arrayBuffer: async () => value.slice().buffer } : null;
      },
      put: async (key: string, value: Uint8Array) => {
        if (putGate && key.endsWith("/" + putGate.id)) {
          const gate = putGate;
          putGate = undefined;
          gate.gate.entered.resolve();
          await gate.gate.release.promise;
        }
        objects.set(key, value.slice());
        return { key };
      },
      delete: async (keys: string | string[]) => {
        if (deleteFails) throw new Error("Synthetic deletion failure.");
        for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
      },
      list: async () => ({ objects: [], truncated: false }),
    },
  };
  const deployment = {
    allocation: async () => ({ id: provisioning, ...owner, status: "active" }),
    writerGeneration: async () => generation,
    storagePrefix: () => "synthetic-owner/",
    assertErasure: async () => {},
    vault: () => ({ fetch: async () => Response.json({}) }),
  };
  let browser = new CloudflareBrowserHost(state, environment, deployment);
  await browser.bootstrap(owner, provisioning);
  database.run("INSERT OR IGNORE INTO browser_boot VALUES(1,1,?,'running')", [
    "synthetic-container-token",
  ]);
  const post = (path: string, body: z.infer<ReturnType<typeof z.json>>, credential = generation) =>
    browser.fetch(
      new Request("http://browser" + path, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        body: JSON.stringify(body),
      }),
    );
  const admit = () => post("/runs", { sessionId: "session", runId: "run" });
  const collect = (kind: "evidence" | "download") =>
    post(`/runs/${run}/tools`, {
      sessionId: "session",
      name: kind === "evidence" ? "browser_act" : "browser_tabs",
      input:
        kind === "evidence" ? { tab: "tab", action: { type: "click", target: "stale-ref" } } : {},
    });
  const read = (kind: "evidence" | "download", sessionId = "session") =>
    post(`/runs/${run}/artifacts/${(kind === "evidence" ? evidence : download).artifact.id}`, {
      sessionId,
    });
  return {
    database,
    objects,
    calls,
    producerState: () => ({ disposed: producerDisposed, discardCalls }),
    post,
    admit,
    collect,
    read,
    reload: () => {
      browser = new CloudflareBrowserHost(state, environment, deployment);
    },
    lose: () => {
      running = false;
      database.run("UPDATE browser_boot SET stopped='lost'");
    },
    gateGet: (kind: "evidence" | "download") => {
      const gate = barrier();
      getGate = { id: (kind === "evidence" ? evidence : download).artifact.id, gate };
      return gate;
    },
    gatePut: (kind: "evidence" | "download") => {
      const gate = barrier();
      putGate = { id: (kind === "evidence" ? evidence : download).artifact.id, gate };
      return gate;
    },
    failDeletion: () => {
      deleteFails = true;
    },
    alter: (callback: typeof altered) => {
      altered = callback;
    },
    close: async () => {
      getGate?.gate.release.resolve();
      putGate?.gate.release.resolve();
      await Promise.allSettled(jobs);
      database.close();
    },
  };
}

for (const credential of ["ok", "refused", "lost"] as const) {
  test(`credential ${credential} permanently revokes evidence while retaining downloads`, async () => {
    const f = await fixture({ credential });
    try {
      expect((await f.admit()).status).toBe(200);
      await f.collect("evidence");
      await f.collect("download");
      expect((await f.read("evidence")).status).toBe(200);
      expect((await f.read("evidence", "another-session")).status).toBe(404);
      await f.post(`/runs/${run}/fill-payment-credential`, card).catch(() => {});
      expect((await f.read("evidence")).status).toBe(409);
      expect(await (await f.read("download")).json()).toEqual({ data: download.data });
      f.reload();
      f.lose();
      expect((await f.read("evidence")).status).toBe(409);
      expect(await (await f.read("download")).json()).toEqual({ data: download.data });
      expect(f.calls.filter((path) => path === "/runs")).toHaveLength(1);
      expect((await f.post(`/runs/${run}/discard`, { sessionId: "session" })).status).toBe(200);
      expect((await f.read("download")).status).toBe(404);
      f.reload();
      expect((await f.read("download")).status).toBe(404);
      expect((await f.post(`/runs/${run}/discard`, { sessionId: "session" })).status).toBe(200);
    } finally {
      await f.close();
    }
  });
}

for (const kind of ["evidence", "download"] as const) {
  test(`a credential fence wins a gated ${kind} cache read without revoking downloads`, async () => {
    const f = await fixture();
    let reading: Promise<Response> | undefined;
    let gate: ReturnType<typeof barrier> | undefined;
    try {
      await f.admit();
      await f.collect(kind);
      gate = f.gateGet(kind);
      reading = f.read(kind);
      await Promise.race([
        gate.entered.promise,
        reading.then(() => {
          throw new Error("Read completed before reaching its R2 barrier.");
        }),
      ]);
      await f.post(`/runs/${run}/fill-payment-credential`, card);
      gate.release.resolve();
      const response = await reading;
      expect(response.status).toBe(kind === "evidence" ? 409 : 200);
      if (kind === "download") expect(await response.json()).toEqual({ data: download.data });
    } finally {
      gate?.release.resolve();
      await reading?.catch(() => {});
      await f.close();
    }
  });

  test(`late ${kind} cache writes obey revocation even when R2 deletion fails`, async () => {
    const f = await fixture();
    let collecting: Promise<Response> | undefined;
    let gate: ReturnType<typeof barrier> | undefined;
    try {
      await f.admit();
      gate = f.gatePut(kind);
      f.failDeletion();
      collecting = f.collect(kind);
      await Promise.race([
        gate.entered.promise,
        collecting.then(() => {
          throw new Error("Collection completed before reaching its R2 barrier.");
        }),
      ]);
      await f.post(`/runs/${run}/fill-payment-credential`, card);
      gate.release.resolve();
      await collecting;
      expect(f.objects.size).toBe(1);
      const response = await f.read(kind);
      expect(response.status).toBe(kind === "evidence" ? 409 : 200);
      if (kind === "download") expect(await response.json()).toEqual({ data: download.data });
    } finally {
      gate?.release.resolve();
      await collecting?.catch(() => {});
      await f.close();
    }
  });
}

test("login attempts and discard are durable fences; invalid credentials do not revoke downloads", async () => {
  const f = await fixture();
  try {
    await f.admit();
    await f.collect("evidence");
    await f.collect("download");
    expect(
      (
        await f.post(`/runs/${run}/fill-payment-credential`, {
          ...card,
          credential: { type: "card" },
        })
      ).status,
    ).toBe(400);
    expect((await f.read("evidence")).status).toBe(200);
    const login = {
      sessionId: "session",
      name: "browser_fill_login",
      input: {
        tab: "tab",
        target: { account: "work-account", origin: "https://login.test", revision: "revision" },
      },
    };
    expect((await f.post(`/runs/${run}/tools`, login)).status).toBe(200);
    expect((await f.read("evidence")).status).toBe(409);
    await f.post(`/runs/${run}/finish`, { sessionId: "session" });
    f.reload();
    expect(await (await f.read("download")).json()).toEqual({ data: download.data });
    expect((await f.read("evidence")).status).toBe(409);
    await f.post(`/runs/${run}/discard`, { sessionId: "session" });
    expect((await f.read("download")).status).toBe(404);
  } finally {
    await f.close();
  }
});

for (const mismatch of ["id", "size"] as const) {
  test(`host rejects producer attestation with wrong ${mismatch}`, async () => {
    const f = await fixture();
    try {
      await f.admit();
      f.alter((value) => ({
        ...value,
        artifact: {
          ...value.artifact,
          [mismatch]: mismatch === "id" ? crypto.randomUUID() : value.artifact.size + 1,
        },
      }));
      expect((await f.collect("evidence")).status).toBe(409);
      expect(f.objects.size).toBe(0);
    } finally {
      await f.close();
    }
  });
}

test("retained-schema migration preserves copied bytes and refuses unclassified lost artifacts", async () => {
  const original = await fixture();
  let migrated: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await original.admit();
    await original.collect("evidence");
    await original.collect("download");
    original.database.exec(
      "DROP TABLE IF EXISTS browser_artifact_kind; DROP TABLE IF EXISTS browser_run_policy",
    );
    const rows = original.database.query("SELECT * FROM browser_runs").all();
    const artifacts = original.database
      .query("SELECT * FROM browser_artifacts ORDER BY artifact")
      .all();
    const copy = Database.deserialize(original.database.serialize());
    migrated = await fixture({ database: copy, objects: new Map(original.objects) });
    expect(copy.query("SELECT * FROM browser_runs").all()).toEqual(rows);
    expect(copy.query("SELECT * FROM browser_artifacts ORDER BY artifact").all()).toEqual(
      artifacts,
    );
    // Unknown kind/policy is never optimistically interpreted as a safe download/evidence.
    migrated.lose();
    expect((await migrated.read("evidence")).status).toBe(409);
    expect((await migrated.read("download")).status).toBe(409);
    expect(migrated.objects.size).toBe(original.objects.size);
    expect(migrated.calls).toEqual([]);
  } finally {
    await migrated?.close();
    await original.close();
  }
});

test("exact surviving producers recover old download classification without re-enabling evidence", async () => {
  const original = await fixture();
  let migrated: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await original.admit();
    await original.collect("evidence");
    await original.collect("download");
    original.database.exec(
      "DROP TABLE IF EXISTS browser_artifact_kind; DROP TABLE IF EXISTS browser_run_policy",
    );
    const copy = Database.deserialize(original.database.serialize());
    migrated = await fixture({ database: copy, objects: new Map(original.objects) });
    expect((await migrated.read("evidence")).status).toBe(409);
    expect(await (await migrated.read("download")).json()).toEqual({ data: download.data });
    const policies = copy.query("SELECT * FROM browser_run_policy").all();
    const kinds = copy.query("SELECT * FROM browser_artifact_kind ORDER BY artifact").all();
    migrated.reload();
    expect(copy.query("SELECT * FROM browser_run_policy").all()).toEqual(policies);
    expect(copy.query("SELECT * FROM browser_artifact_kind ORDER BY artifact").all()).toEqual(
      kinds,
    );
    migrated.lose();
    expect(await (await migrated.read("download")).json()).toEqual({ data: download.data });
    expect((await migrated.read("evidence")).status).toBe(409);
    expect(copy.query("SELECT COUNT(*) AS n FROM browser_artifacts").get()).toEqual({ n: 2 });
    expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally {
    await migrated?.close();
    await original.close();
  }
});

for (const discard of ["lost-before", "lost-after", "refused"] as const) {
  test(`discard ${discard} stays fenced while a reloaded host retries producer cleanup`, async () => {
    const f = await fixture({ discard });
    try {
      await f.admit();
      await f.collect("download");
      const first = await f
        .post(`/runs/${run}/discard`, { sessionId: "session" })
        .catch(() => undefined);
      if (discard === "refused") expect(first?.status).toBe(503);
      else expect(first).toBeUndefined();
      expect((await f.read("download")).status).toBe(404);
      f.reload();
      expect((await f.post(`/runs/${run}/discard`, { sessionId: "session" })).status).toBe(200);
      expect(f.producerState()).toEqual({ disposed: true, discardCalls: 2 });
      expect(f.database.query("SELECT finished FROM browser_runs WHERE id=?").get(run)).toEqual({
        finished: 1,
      });
      f.lose();
      expect((await f.post(`/runs/${run}/discard`, { sessionId: "session" })).status).toBe(200);
      expect(f.producerState().discardCalls).toBe(2);
      expect((await f.read("download")).status).toBe(404);
    } finally {
      await f.close();
    }
  });
}

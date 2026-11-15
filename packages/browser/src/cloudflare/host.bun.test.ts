import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { CloudflareBrowserHost, type CloudflareBrowserContainer } from "./host";

/** workerd's SQL cursor: iterable, with `toArray()`. */
function cursor<Row>(rows: Row[]) {
  return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
}

afterEach(() => setSystemTime());

/** A Container that records how the Durable Object holds it. */
function container(running = true) {
  const calls: string[] = [];
  const machine: CloudflareBrowserContainer = {
    running,
    start: () => {},
    destroy: async () => {},
    getTcpPort: () => ({
      fetch: async () => new Response(null, { status: 500 }),
    }),
    setInactivityTimeout: async (ms) => {
      calls.push(`timeout ${ms}`);
    },
    monitor: () => {
      calls.push("monitor");
      return new Promise(() => {});
    },
    interceptOutboundHttp: async () => {},
  };
  return { machine, calls };
}

function host(machine: CloudflareBrowserContainer | undefined, idleSeconds?: string) {
  const database = new Database(":memory:");
  const state = {
    id: { toString: () => "browser" },
    storage: {
      sql: {
        exec: (sql: string, ...bindings: never[]) =>
          sql.trimStart().startsWith("SELECT")
            ? cursor(database.query(sql).all(...bindings))
            : (database.run(sql, bindings), cursor([])),
      },
      transactionSync: <Result>(callback: () => Result) => callback(),
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      deleteAll: async () => {},
    },
    container: machine,
    waitUntil: () => {},
  };
  // A request that is refused early touches neither the bindings nor the deployment.
  const refused = (): never => {
    throw new Error("Not reached.");
  };
  return new CloudflareBrowserHost(
    state,
    {
      BROWSER: { idFromName: () => ({ toString: () => "browser" }) },
      OUTPUT_BUCKET: { get: refused, put: refused, delete: refused, list: refused },
      BROWSER_IDLE_SECONDS: idleSeconds,
    },
    {
      allocation: refused,
      writerGeneration: refused,
      storagePrefix: refused,
      assertErasure: refused,
      vault: () => ({ fetch: async () => Response.json({}) }),
    },
  );
}

const request = () => new Request("http://browser/runs/lookup");

test("a reloaded Browser object holds the Container it did not start, once, and renews the hold", async () => {
  setSystemTime(new Date("2026-10-14T00:00:00Z"));
  const { machine, calls } = container();
  const browser = host(machine);
  await browser.fetch(request());
  expect(calls).toEqual([`timeout ${20 * 60_000}`, "monitor"]);
  await browser.fetch(request());
  expect(calls).toEqual([`timeout ${20 * 60_000}`, "monitor"]);
  setSystemTime(new Date("2026-10-14T00:01:00Z"));
  await browser.fetch(request());
  expect(calls).toEqual([`timeout ${20 * 60_000}`, "monitor", "monitor"]);
});

test("a Container is only held while it runs", async () => {
  const stopped = container(false);
  await host(stopped.machine).fetch(request());
  await host(undefined).fetch(request());
  expect(stopped.calls).toEqual([]);
});

test("a long idle setting stops the Container before its hold can lapse", async () => {
  const { machine, calls } = container();
  await host(machine, "86400").fetch(request());
  expect(calls[0]).toBe(`timeout ${2 * 13 * 60_000}`);
});

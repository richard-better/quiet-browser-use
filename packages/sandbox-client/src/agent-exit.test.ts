import { expect, test } from "bun:test";
import { SandboxAgent } from "./agent";
import { SandboxExecutionEnv } from "./env";
import { SandboxConnection } from "./client";
import { contextWithSignal } from "./context";
import { encodeFrame, FrameDecoder, type FrameHeader } from "./frames";

type Hello = { pid: number; inProcessOps: string[] };
const DAEMON: Hello = { pid: 4242, inProcessOps: ["stat", "read", "write"] };

/**
 * An agent process behind one connection: it answers `hello` and a `stat` of the root directory
 * (a command's working-directory check), and holds every other request.
 */
function fakeProcess(hello: Hello = DAEMON, pid = hello.pid) {
  const decoder = new FrameDecoder();
  const requests: FrameHeader[] = [];
  const exit = Promise.withResolvers<void>();
  let kills = 0;
  let connection!: SandboxConnection;
  connection = new SandboxConnection({
    write: (bytes) => {
      for (const { header } of decoder.push(bytes)) {
        let value: FrameHeader[string] | undefined;
        if (header.op === "hello") value = { protocol: 1, confinement: "none", ...hello };
        else if (header.op === "stat" && header.path === "/")
          value = { kind: "directory", size: 0, mtimeMs: 0 };
        if (value === undefined) requests.push(header);
        else {
          const reply = { id: header.id!, type: "result", value };
          queueMicrotask(() => connection.receive(encodeFrame(reply)));
        }
      }
    },
    end: () => {},
  });
  return {
    connection,
    requests,
    exit,
    pid,
    get kills() {
      return kills;
    },
    kill: () => {
      kills++;
    },
  };
}

type Process = ReturnType<typeof fakeProcess>;

function agentOf(processes: Process[]) {
  let next = 0;
  return new SandboxAgent({
    accept: ["none"],
    async open() {
      const process = processes[next++]!;
      return {
        connection: process.connection,
        process: { pid: process.pid, exited: process.exit.promise, kill: process.kill },
        close: () => process.connection.close(),
      };
    },
  });
}

/** Records how each request's settlement evidence and observation ended. */
function observed() {
  const attempts: { op: string; settled: boolean; finished: boolean }[] = [];
  return {
    attempts,
    requestAttempt(op: string) {
      const attempt = { op, settled: false, finished: false };
      attempts.push(attempt);
      return {
        connected: () => {},
        confirmedSettled: () => {
          attempt.settled = true;
        },
        finished: () => {
          attempt.finished = true;
        },
      };
    },
  };
}

const context = () => contextWithSignal(undefined);
const settle = () => new Promise((resolve) => setImmediate(resolve));
const policy = { read: ["/"], write: ["/"] };

async function sent(process: Process, count: number) {
  while (process.requests.length < count) await settle();
  return process.requests.map((request) => request.op);
}

test("a lost file request stays observed until the exit of the process that served it settles it", async () => {
  const first = fakeProcess();
  const second = fakeProcess();
  const agent = agentOf([first, second]);
  const attempts = observed();
  const env = agent.env({ ...attempts, id: "fake", cwd: "/", policy });

  const lost = env.fileInfo("/held", context());
  await sent(first, 1);
  first.connection.disconnect("agent closed its output");
  expect((await lost).ok).toBe(false);
  // The lost connection ends its process at once.
  expect(first.kills).toBe(1);
  expect(attempts.attempts).toEqual([{ op: "stat", settled: false, finished: false }]);

  // The next request reaches a replacement process; that process's exit proves nothing of the old one.
  const later = env.fileInfo("/other", context());
  await sent(second, 1);
  second.exit.resolve();
  await settle();
  expect(attempts.attempts[0]).toMatchObject({ settled: false, finished: false });

  first.exit.resolve();
  await settle();
  expect(attempts.attempts[0]).toMatchObject({ settled: true, finished: true });
  second.connection.close();
  await later;
});

test("a rejected exit keeps a lost file request's claim and ends its observation", async () => {
  const process = fakeProcess();
  const attempts = observed();
  const env = agentOf([process]).env({ ...attempts, id: "fake", cwd: "/", policy });
  const lost = env.fileInfo("/held", context());
  await sent(process, 1);
  process.connection.disconnect("agent closed its output");
  await lost;
  await settle();
  expect(attempts.attempts[0]).toMatchObject({ settled: false, finished: false });
  process.exit.reject(new Error("exit not observed"));
  await settle();
  expect(attempts.attempts[0]).toMatchObject({ settled: false, finished: true });
});

test("an agent's exit does not settle a lost command, whose processes can outlive it", async () => {
  const process = fakeProcess();
  const attempts = observed();
  const env = agentOf([process]).env({ ...attempts, id: "fake", cwd: "/", policy });
  const command = env.exec(["/bin/true"], { cwd: "/" }, context());
  const file = env.fileInfo("/held", context());
  expect((await sent(process, 2)).sort()).toEqual(["exec", "stat"]);
  process.connection.disconnect("agent closed its output");
  await Promise.all([command, file]);
  process.exit.resolve();
  await settle();
  // The answered working-directory check and the lost stat settle; the lost exec stays held.
  const outcomes = attempts.attempts.map(({ op, settled }) => `${op}:${settled}`).sort();
  expect(outcomes).toEqual(["exec:false", "stat:true", "stat:true"]);
});

for (const [name, process] of [
  ["a launcher whose pid is not the agent's", () => fakeProcess(DAEMON, DAEMON.pid + 1)],
  ["an op the agent does not run in process", () => fakeProcess({ ...DAEMON, inProcessOps: [] })],
] as const)
  test(`exit evidence settles nothing for ${name}`, async () => {
    const child = process();
    const attempts = observed();
    const env = agentOf([child]).env({ ...attempts, id: "fake", cwd: "/", policy });
    const lost = env.fileInfo("/held", context());
    await sent(child, 1);
    child.connection.disconnect("agent closed its output");
    await lost;
    child.exit.resolve();
    await settle();
    expect(attempts.attempts).toEqual([{ op: "stat", settled: false, finished: true }]);
  });

test("a lost managed socket request settles only after its exact sandbox instance terminates", async () => {
  const process = fakeProcess();
  const attempts = observed();
  const terminated = Promise.withResolvers<void>();
  let released = false;
  const env = new SandboxExecutionEnv({
    ...attempts,
    id: "managed",
    cwd: "/",
    policy,
    connection: async () => process.connection,
    lease: async () => ({
      generation: 1,
      verify: async () => {},
      release: () => {
        released = true;
      },
      terminated: () => terminated.promise,
    }),
  });
  const lost = env.fileInfo("/held", context());
  await sent(process, 1);
  process.connection.disconnect("agent closed its output");
  expect((await lost).ok).toBe(false);
  expect(released).toBe(true);
  expect(attempts.attempts[0]?.settled).toBe(false);
  // Lease release and connection closure are not proof that the instance has ended.
  terminated.resolve();
  await settle();
  expect(attempts.attempts[0]?.settled).toBe(true);
});

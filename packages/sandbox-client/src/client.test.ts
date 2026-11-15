import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { z } from "zod";
import { SandboxConnection, type AgentResult, type SandboxTransport } from "./client";
import { encodeFrame, FrameDecoder, type FrameHeader } from "./frames";

type Request = { header: FrameHeader; body: Uint8Array };

/** An in-memory agent: records every request frame and replies only when the test says so. */
class FakeAgent {
  readonly requests: Request[] = [];
  ended = false;
  private readonly decoder = new FrameDecoder();
  readonly connection: SandboxConnection;

  constructor() {
    const transport: SandboxTransport = {
      write: (bytes) => {
        for (const frame of this.decoder.push(bytes)) this.requests.push(frame);
      },
      end: () => {
        this.ended = true;
      },
    };
    this.connection = new SandboxConnection(transport);
  }

  reply(header: FrameHeader, body: Uint8Array = new Uint8Array()): void {
    this.connection.receive(encodeFrame(header, body));
  }

  result(id: number, value: JsonValue = {}, body?: Uint8Array): void {
    this.reply({ id, type: "result", value }, body);
  }

  error(id: number, code: string, message: string): void {
    this.reply({ id, type: "error", code, message });
  }

  idOf(op: string, index = 0): number {
    return z
      .number()
      .parse(this.requests.filter((request) => request.header.op === op)[index]?.header.id);
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("SandboxConnection", () => {
  test("correlates replies to requests when they arrive out of order", async () => {
    const agent = new FakeAgent();
    const first = agent.connection.request("stat", { path: "/a" });
    const second = agent.connection.request("stat", { path: "/b" });
    agent.result(2, { kind: "file" });
    agent.result(1, { kind: "directory" });
    expect(await first).toEqual({ ok: true, value: { kind: "directory" }, body: new Uint8Array() });
    expect(await second).toEqual({ ok: true, value: { kind: "file" }, body: new Uint8Array() });
  });

  test("sends op, params, id and body in the request frame", () => {
    const agent = new FakeAgent();
    void agent.connection.request(
      "write",
      { path: "/x", mode: "append" },
      { body: new TextEncoder().encode("hi") },
    );
    expect(agent.requests[0]?.header).toEqual({ path: "/x", mode: "append", id: 1, op: "write" });
    expect(text(agent.requests[0]?.body ?? new Uint8Array())).toBe("hi");
  });

  test("returns the reply body for read results", async () => {
    const agent = new FakeAgent();
    const pending = agent.connection.request("read", { path: "/x", offset: 0, length: 3 });
    agent.result(1, { eof: true }, new TextEncoder().encode("abc"));
    const result = await pending;
    expect(result.ok && text(result.body)).toBe("abc");
  });

  test("routes output events only to the request they belong to", async () => {
    const agent = new FakeAgent();
    const seen: string[] = [];
    const other: string[] = [];
    const exec = agent.connection.request(
      "exec",
      {},
      { onOutput: (chunk) => seen.push(text(chunk)) },
    );
    void agent.connection.request("exec", {}, { onOutput: (chunk) => other.push(text(chunk)) });
    agent.reply({ id: 1, type: "output" }, new TextEncoder().encode("one\n"));
    agent.reply({ id: 2, type: "output" }, new TextEncoder().encode("two\n"));
    agent.reply({ id: 1, type: "output" }, new TextEncoder().encode("three\n"));
    agent.result(1, { exitCode: 0 });
    expect(seen).toEqual(["one\n", "three\n"]);
    expect(other).toEqual(["two\n"]);
    expect(await exec).toMatchObject({ ok: true, value: { exitCode: 0 } });
  });

  test("maps error replies to codes with errno", async () => {
    const agent = new FakeAgent();
    const pending = agent.connection.request("stat", { path: "/missing" });
    agent.reply({ id: 1, type: "error", code: "unknown", message: "EBUSY", errno: "EBUSY" });
    expect(await pending).toEqual({ ok: false, code: "unknown", message: "EBUSY", errno: "EBUSY" });
  });

  test("an unsettled error reply is no settlement evidence: its work may still run", async () => {
    const agent = new FakeAgent();
    const pending = agent.connection.request("exec", { argv: ["sleep", "30"] });
    agent.reply({ id: 1, type: "error", code: "unknown", message: "lost", unsettled: true });
    expect(await pending).toEqual({
      ok: false,
      code: "unknown",
      message: "lost",
      unanswered: true,
    });
  });

  test("sends cancel for the request when its signal aborts, and settles on the agent's reply", async () => {
    const agent = new FakeAgent();
    const controller = new AbortController();
    const pending = agent.connection.request("exec", {}, { signal: controller.signal });
    controller.abort();
    const cancel = agent.requests.find((request) => request.header.op === "cancel");
    expect(cancel?.header.target).toBe(1);
    agent.result(z.number().parse(cancel?.header.id), {});
    agent.error(1, "aborted", "aborted");
    expect(await pending).toEqual({ ok: false, code: "aborted", message: "aborted" });
  });

  test("does not send anything when the signal is already aborted", async () => {
    const agent = new FakeAgent();
    const result = await agent.connection.request(
      "stat",
      { path: "/a" },
      { signal: AbortSignal.abort() },
    );
    expect(result).toEqual({ ok: false, code: "aborted", message: "aborted" });
    expect(agent.requests).toHaveLength(0);
  });

  test("fails every outstanding request as unanswered when the stream ends", async () => {
    const agent = new FakeAgent();
    const first = agent.connection.request("stat", { path: "/a" });
    const second = agent.connection.request("exec", {});
    agent.connection.disconnect("agent closed the connection");
    const expected: AgentResult = {
      ok: false,
      code: "unknown",
      message: "agent closed the connection",
      unanswered: true,
    };
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(agent.ended).toBe(true);
  });

  test("fails later requests immediately without writing", async () => {
    const agent = new FakeAgent();
    agent.connection.disconnect("gone");
    const result = await agent.connection.request("stat", { path: "/a" });
    expect(result).toEqual({ ok: false, code: "unknown", message: "gone" });
    expect(agent.requests).toHaveLength(0);
  });

  test("closes the connection on a reply with a malformed header", async () => {
    const agent = new FakeAgent();
    const pending = agent.connection.request("stat", { path: "/a" });
    agent.reply({ id: 1, type: "bogus" });
    expect((await pending).ok).toBe(false);
    expect(agent.ended).toBe(true);
  });

  test("closes the connection on a reply for an unknown request", async () => {
    const agent = new FakeAgent();
    const pending = agent.connection.request("stat", { path: "/a" });
    agent.result(99, {});
    expect(await pending).toMatchObject({ ok: false, code: "unknown" });
  });

  test("close fails outstanding requests and ends the transport", async () => {
    const agent = new FakeAgent();
    const pending = agent.connection.request("stat", { path: "/a" });
    agent.connection.close();
    expect(await pending).toMatchObject({
      ok: false,
      code: "unknown",
      message: "connection closed",
      unanswered: true,
    });
    expect(agent.ended).toBe(true);
  });
});

/** A checksum that changes if any byte is missing, duplicated or reordered. */
function checksum(bytes: Uint8Array): number {
  let sum = 0;
  for (const byte of bytes) sum = (sum * 31 + byte) % 1_000_000_007;
  return sum;
}

describe("SandboxConnection over a Unix socket", () => {
  test("delivers a multi-megabyte request body without truncation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-socket-"));
    const path = join(dir, "agent.sock");
    // A stub agent that checks each request body and replies with its length and checksum.
    const server = Bun.listen<{ decoder: FrameDecoder }>({
      unix: path,
      socket: {
        open(socket) {
          socket.data = { decoder: new FrameDecoder() };
        },
        data(socket, data) {
          for (const frame of socket.data.decoder.push(data)) {
            socket.write(
              encodeFrame({
                id: z.number().parse(frame.header.id),
                type: "result",
                value: { length: frame.body.length, sum: checksum(frame.body) },
              }),
            );
          }
        },
      },
    });
    const connection = await SandboxConnection.connectUnix(path);
    try {
      const body = new Uint8Array(8 * 1024 * 1024).map((_, index) => (index * 7) % 251);
      const reply = await connection.request("write", { path: "/large" }, { body });
      expect(reply).toEqual({
        ok: true,
        value: { length: body.length, sum: checksum(body) },
        body: new Uint8Array(0),
      });
    } finally {
      connection.close();
      server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

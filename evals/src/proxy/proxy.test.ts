import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import { z } from "zod";
import { asResponse } from "../gemini-live";
import { SpendMeter } from "../spend-guard";
import { RECORDED_SSE_EVENTS } from "../fake-codex/server";
import { startProxy, type LedgerEntry, type ScopeOptions } from "./proxy";

const credential = { access: "owner-access-token", accountId: "owner-account" };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

type Received = { authorization?: string; accountId?: string; body: Record<string, unknown> };

/**
 * A Codex backend that answers every request with the recorded SSE capture, or a refusal.
 * `events` replaces the capture; `holdOpen` keeps the stream open after its last event until the
 * proxy hangs up, as the real backend can for a moment after `response.completed`.
 */
async function upstream(
  options: {
    usage?: Record<string, unknown>;
    status?: number;
    /** The error body sent with `status`. */
    error?: string;
    events?: typeof RECORDED_SSE_EVENTS;
    holdOpen?: boolean;
  } = {},
) {
  const received: Received[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received.push({
      authorization: request.headers.authorization,
      accountId: z.string().optional().parse(request.headers["chatgpt-account-id"]),
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    if (options.status) {
      response.writeHead(options.status, { "content-type": "application/json" });
      response.end(
        options.error ?? JSON.stringify({ detail: "Could not validate your credentials." }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of options.events ?? RECORDED_SSE_EVENTS) {
      const sent =
        event.type === "response.completed" && options.usage
          ? {
              ...event,
              response: {
                ...z.record(z.string(), z.json()).parse(event.response),
                usage: options.usage,
              },
            }
          : event;
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(sent)}\n\n`);
    }
    if (options.holdOpen) await new Promise((resolve) => response.on("close", resolve));
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  stops.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}/backend-api/codex`, received };
}

async function proxyFor(url: string, cap: number, scopeOptions: ScopeOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "bench-proxy-test-"));
  const ledgerPath = join(directory, "ledger.jsonl");
  const proxy = await startProxy({
    upstream: url,
    credential,
    model: "gpt-6.1-sol",
    meter: new SpendMeter(cap),
    ledgerPath,
  });
  stops.push(() => proxy.stop());
  const scope = proxy.open(
    { run: "r1", arm: "quiet", scenario: "invoice-table", repetition: 1 },
    join(directory, "trace"),
    scopeOptions,
  );
  const ledger = async () =>
    (await readFile(ledgerPath, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LedgerEntry);
  return { proxy, scope, ledger, directory };
}

const ask = (url: string, token: string, body: Record<string, unknown>) =>
  fetch(`${url}/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("an AI SDK model reads the recorded Codex reply through the proxy, metered at list price", async () => {
  const codex = await upstream();
  const { proxy, scope, ledger, directory } = await proxyFor(codex.url, 5);
  const model = createOpenAI({ baseURL: scope.responsesUrl, apiKey: scope.token }).responses(
    "gpt-6.1-sol",
  );
  const result = await generateText({
    model,
    system: "Be brief.",
    prompt: "Reply exactly OK.",
    providerOptions: { openai: { store: false } },
  });
  expect(result.text).toBe("OK");
  // The backend got the owner's token, never the arm's, and a Codex body.
  expect(codex.received[0]!.authorization).toBe(`Bearer ${credential.access}`);
  expect(codex.received[0]!.accountId).toBe(credential.accountId);
  expect(codex.received[0]!.body).toMatchObject({
    instructions: "Be brief.",
    store: false,
    stream: true,
  });
  const [entry] = await ledger();
  // The capture's usage: 26 input and 5 output tokens at $2 and $10 per million.
  expect(entry).toMatchObject({
    outcome: "ok",
    inputTokens: 26,
    outputTokens: 5,
    usageReported: true,
  });
  expect(entry!.usd).toBeCloseTo((26 * 2 + 5 * 10) / 1_000_000, 12);
  expect(scope.close()).toMatchObject({ calls: 1, environment: ["Reply exactly OK."] });
  expect(proxy.capReached).toBe(false);
  const trace = await readdir(join(directory, "trace", "model"));
  expect(trace.sort()).toEqual(["1-request.json", "1-response.sse"]);
});

test("a call that asks for priority processing is metered at twice the list price", async () => {
  const codex = await upstream();
  const { scope, ledger } = await proxyFor(codex.url, 5);
  const model = createOpenAI({ baseURL: scope.responsesUrl, apiKey: scope.token }).responses(
    "gpt-6.1-sol",
  );
  await generateText({
    model,
    prompt: "Reply exactly OK.",
    providerOptions: { openai: { store: false, serviceTier: "priority" } },
  });
  expect(codex.received[0]!.body).toMatchObject({ service_tier: "priority" });
  const [entry] = await ledger();
  expect(entry).toMatchObject({ outcome: "ok", serviceTier: "priority" });
  expect(entry!.usd).toBeCloseTo((2 * (26 * 2 + 5 * 10)) / 1_000_000, 12);
});

test("a scope's service tier is set on each request that names none, and metered at its price", async () => {
  const codex = await upstream();
  const { scope, ledger } = await proxyFor(codex.url, 5, { serviceTier: "priority" });
  const model = createOpenAI({ baseURL: scope.responsesUrl, apiKey: scope.token }).responses(
    "gpt-6.1-sol",
  );
  await generateText({
    model,
    prompt: "Reply exactly OK.",
    providerOptions: { openai: { store: false } },
  });
  expect(codex.received[0]!.body).toMatchObject({ service_tier: "priority" });
  const [entry] = await ledger();
  expect(entry).toMatchObject({ outcome: "ok", serviceTier: "priority" });
  expect(entry!.usd).toBeCloseTo((2 * (26 * 2 + 5 * 10)) / 1_000_000, 12);
});

test("a streaming client gets the Responses events without Codex's sideband", async () => {
  const codex = await upstream();
  const { scope } = await proxyFor(codex.url, 5);
  const response = await ask(scope.responsesUrl, scope.token, {
    model: "gpt-6.1-sol",
    input: "Reply exactly OK.",
    stream: true,
  });
  const text = await response.text();
  const types = [...text.matchAll(/^event: (.+)$/gm)].map((match) => match[1]);
  expect(types).toEqual(
    RECORDED_SSE_EVENTS.map((event) => event.type).filter((type) => type !== "response.metadata"),
  );
});

test("a request that could cross the cap is refused unsent", async () => {
  const codex = await upstream();
  // One call can bill up to 128,000 output tokens, $1.28, so a $1 cap refuses the first.
  const { proxy, scope, ledger } = await proxyFor(codex.url, 1);
  const response = await ask(scope.responsesUrl, scope.token, {
    model: "gpt-6.1-sol",
    input: "Hello",
  });
  expect(response.status).toBe(402);
  expect(await response.json()).toMatchObject({
    error: { code: "spend_cap_reached", message: expect.stringContaining("$1.00 spend cap") },
  });
  expect(codex.received).toHaveLength(0);
  expect(proxy.capReached).toBe(true);
  expect(await ledger()).toMatchObject([{ outcome: "refused-cap", status: 402, usd: 0 }]);
  expect(scope.close().refusedForCap).toBe(true);
});

test("the cap refuses the call after the one that spent most of it", async () => {
  // 300,000 input tokens bill at the long-input rate, $4 per million: $1.20.
  const codex = await upstream({
    usage: { input_tokens: 300_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0 },
  });
  const { proxy, scope, ledger } = await proxyFor(codex.url, 2);
  const body = { model: "gpt-6.1-sol", input: "Hello" };
  expect((await ask(scope.responsesUrl, scope.token, body)).status).toBe(200);
  expect(proxy.capReached).toBe(false);
  expect((await ask(scope.responsesUrl, scope.token, body)).status).toBe(402);
  expect(codex.received).toHaveLength(1);
  const entries = await ledger();
  expect(entries.map((entry) => entry.outcome)).toEqual(["ok", "refused-cap"]);
  expect(entries[0]!.usd).toBeCloseTo(1.2, 10);
  expect(entries[1]!.totalUsd).toBeCloseTo(1.2, 10);
});

test("calls of runs going on at once never hold more than the cap between them", async () => {
  // Each reply reports 300,000 input tokens, $1.20; each call is held at $1.28 until it settles.
  // A $3 cap fits two calls in flight, not three.
  const usage = {
    input_tokens: 300_000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 0,
  };
  const held: (() => void)[] = [];
  let received = 0;
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    received++;
    await new Promise<void>((resolve) => held.push(resolve));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of RECORDED_SSE_EVENTS) {
      const sent =
        event.type === "response.completed"
          ? {
              ...event,
              response: { ...z.record(z.string(), z.json()).parse(event.response), usage },
            }
          : event;
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(sent)}\n\n`);
    }
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  stops.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { proxy, ledger, directory } = await proxyFor(
    `http://127.0.0.1:${port}/backend-api/codex`,
    3,
  );
  const scopes = [2, 3, 4].map((run) =>
    proxy.open(
      { run: `r${run}`, arm: "quiet", scenario: "invoice-table", repetition: 1 },
      join(directory, `trace-${run}`),
    ),
  );
  const body = { model: "gpt-6.1-sol", input: "Hello" };
  const replies = scopes.map((scope) => ask(scope.responsesUrl, scope.token, body));
  const until = async (done: () => boolean | Promise<boolean>) => {
    while (!(await done())) await Bun.sleep(5);
  };
  await until(() => held.length === 2);
  await Bun.sleep(50);
  // The third run's call waits for the two in flight rather than being sent beside them.
  expect(received).toBe(2);
  // Once the first settles at $1.20, $1.20 + two calls held at $1.28 would cross $3: it waits on.
  held.shift()!();
  await until(async () => (await ledger()).length === 1);
  await Bun.sleep(50);
  expect(received).toBe(2);
  // Once the second settles too, $2.40 + $1.28 would cross the cap whatever happens: refused.
  held.shift()!();
  const statuses = (await Promise.all(replies)).map((response) => response.status).toSorted();
  expect(statuses).toEqual([200, 200, 402]);
  expect(received).toBe(2);
  expect(proxy.capReached).toBe(true);
  const entries = await ledger();
  expect(entries.map((entry) => entry.outcome).toSorted()).toEqual(["ok", "ok", "refused-cap"]);
  expect(Math.max(...entries.map((entry) => entry.totalUsd))).toBeCloseTo(2.4, 10);
});

test("unknown tokens, other models and unknown routes are refused without a call", async () => {
  const codex = await upstream();
  const { scope } = await proxyFor(codex.url, 5);
  expect(
    (await ask(scope.responsesUrl, "not-a-token", { model: "gpt-6.1-sol", input: "x" })).status,
  ).toBe(401);
  const other = await ask(scope.responsesUrl, scope.token, { model: "gpt-6-luna", input: "x" });
  expect(other.status).toBe(400);
  expect(await other.text()).toContain("scope uses gpt-6.1-sol");
  const embeddings = await fetch(`${scope.responsesUrl}/embeddings`, {
    method: "POST",
    headers: { authorization: `Bearer ${scope.token}` },
    body: "{}",
  });
  expect(embeddings.status).toBe(404);
  // A proxy started without a Chat Completions backend refuses that route.
  const chat = await fetch(`${scope.chatUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${scope.token}` },
    body: "{}",
  });
  expect(chat.status).toBe(503);
  expect(codex.received).toHaveLength(0);
});

test("a scope can use its own model, priced as that model, and looks before each request", async () => {
  const codex = await upstream();
  const { proxy, ledger, directory } = await proxyFor(codex.url, 5);
  const looked: number[] = [];
  const judge = proxy.open(
    { run: "r1-judge", arm: "judge", scenario: "invoice-table", repetition: 1 },
    join(directory, "judge"),
    {
      model: "gpt-6-luna",
      beforeForward: async (request) => {
        looked.push(request);
        expect(codex.received).toHaveLength(0);
      },
    },
  );
  const refused = await ask(judge.responsesUrl, judge.token, { model: "gpt-6.1-sol", input: "x" });
  expect(await refused.text()).toContain("scope uses gpt-6-luna");
  const response = await ask(judge.responsesUrl, judge.token, { model: "gpt-6-luna", input: "x" });
  expect(response.status).toBe(200);
  expect(looked).toEqual([2]);
  const entry = (await ledger()).find((line) => line.outcome === "ok")!;
  expect(entry).toMatchObject({ arm: "judge", model: "gpt-6-luna", inputTokens: 26 });
  expect(entry.observerMs).toBeGreaterThanOrEqual(0);
  expect(entry.dispatchedAtMs!).toBeGreaterThanOrEqual(entry.receivedAtMs!);
  expect(Date.parse(entry.at)).toBeGreaterThanOrEqual(entry.dispatchedAtMs!);
  // gpt-6-luna's list price: $0.10 input and $0.50 output per million.
  expect(entry.usd).toBeCloseTo((26 * 0.1 + 5 * 0.5) / 1_000_000, 12);
  // The recorded reply is a message, not a tool call: no actions.
  expect(judge.close()).toMatchObject({ calls: 2, actions: [] });
});

test("a refused access token is reported, so the runner stops", async () => {
  const codex = await upstream({ status: 401 });
  const { proxy, scope, ledger } = await proxyFor(codex.url, 5);
  const response = await ask(scope.responsesUrl, scope.token, { model: "gpt-6.1-sol", input: "x" });
  expect(response.status).toBe(401);
  expect(proxy.upstreamAuthFailed).toBe(true);
  expect(await ledger()).toMatchObject([{ outcome: "upstream-error", status: 401 }]);
});

test("a spent usage allowance is reported, so the runner stops; a plain rate limit is not", async () => {
  const spent = await upstream({
    status: 429,
    error: JSON.stringify({
      type: "error",
      error: {
        type: "GoUsageLimitError",
        message: "OpenCode Go usage limit reached (5-hour, resets in 56m).",
      },
    }),
  });
  const quota = await proxyFor(spent.url, 5);
  await ask(quota.scope.responsesUrl, quota.scope.token, { model: "gpt-6.1-sol", input: "x" });
  expect(quota.proxy.quotaSpent).toMatch(/usage limit reached/);
  const busy = await upstream({ status: 429, error: '{"error":"Too many requests"}' });
  const rate = await proxyFor(busy.url, 5);
  await ask(rate.scope.responsesUrl, rate.scope.token, { model: "gpt-6.1-sol", input: "x" });
  expect(rate.proxy.quotaSpent).toBeUndefined();
});

test("a Codex client's zstd body is forwarded as it was written", async () => {
  const codex = await upstream();
  const { scope } = await proxyFor(codex.url, 5);
  const body = {
    model: "gpt-6.1-sol",
    instructions: "pi",
    input: [{ role: "user", content: [{ type: "input_text", text: "Reply exactly OK." }] }],
    store: false,
    stream: true,
    text: { verbosity: "low" },
    prompt_cache_key: "session",
  };
  const { zstdCompressSync } = await import("node:zlib");
  const response = await fetch(`${scope.codexBaseUrl}/codex/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${scope.token}`,
      "content-type": "application/json",
      "content-encoding": "zstd",
    },
    body: zstdCompressSync(Buffer.from(JSON.stringify(body))),
  });
  const text = await response.text();
  expect(codex.received[0]!.body).toEqual(body);
  // The Codex route passes the reply through, sideband and all.
  expect(text).toContain("response.metadata");
  expect(scope.close().calls).toBe(1);
});

test("a reply that reports no usage is held at its bound for the cap, not charged to the arm", async () => {
  // The backend fails the stream before any usage, as it did when it was overloaded.
  const [created] = RECORDED_SSE_EVENTS;
  const failed = {
    type: "response.failed",
    response: { id: "resp_failed", status: "failed", error: { code: "server_is_overloaded" } },
  };
  const codex = await upstream({
    events: [created!, failed as (typeof RECORDED_SSE_EVENTS)[number]],
  });
  const { proxy, scope, ledger } = await proxyFor(codex.url, 5);
  const response = await ask(scope.responsesUrl, scope.token, { model: "gpt-6.1-sol", input: "x" });
  expect(response.status).toBe(502);
  const [entry] = await ledger();
  expect(entry).toMatchObject({
    outcome: "stream-error",
    usageReported: false,
    inputTokens: 0,
    outputTokens: 0,
    usd: 0,
  });
  // The cap still counts the most the call could have billed: all 128,000 output tokens.
  expect(entry!.unmeteredUsd).toBeGreaterThan(1.28);
  expect(entry!.totalUsd).toBeCloseTo(entry!.unmeteredUsd!, 12);
  expect(scope.close()).toMatchObject({ calls: 1, usd: 0, unmeteredCalls: 1 });
  expect(proxy.capReached).toBe(false);
});

test("a Codex client that hangs up once it has the completed reply is logged as ok", async () => {
  const codex = await upstream({ holdOpen: true });
  const { scope, ledger } = await proxyFor(codex.url, 5);
  const abort = new AbortController();
  const response = await fetch(`${scope.codexBaseUrl}/codex/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${scope.token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", instructions: "pi", input: [], stream: true }),
    signal: abort.signal,
  });
  // Read as pi-ai does, and close the connection at the terminal event.
  const reader = response.body!.getReader();
  let text = "";
  while (!text.includes("response.completed")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The stream ended before its terminal event.");
    text += new TextDecoder().decode(value);
  }
  abort.abort();
  await reader.cancel().catch(() => {});
  let entries = await ledger();
  for (let tries = 0; !entries.length && tries < 100; tries++) {
    await Bun.sleep(10);
    entries = await ledger();
  }
  expect(entries).toMatchObject([
    { outcome: "ok", status: 200, usageReported: true, inputTokens: 26, outputTokens: 5 },
  ]);
  expect(entries[0]!.error).toBeUndefined();
  expect(scope.close()).toMatchObject({ calls: 1, unmeteredCalls: 0, upstreamErrors: [] });
});

test("every request is sent with its run's cache key unless it names its own", async () => {
  const codex = await upstream();
  const { scope } = await proxyFor(codex.url, 5);
  const send = (extra: Record<string, string>) =>
    fetch(`${scope.codexBaseUrl}/codex/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${scope.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        instructions: "pi",
        input: [{ role: "user", content: [{ type: "input_text", text: "Reply exactly OK." }] }],
        store: false,
        stream: true,
        ...extra,
      }),
    }).then((response) => response.text());
  await send({});
  await send({ prompt_cache_key: "own" });
  expect(codex.received.map((request) => request.body.prompt_cache_key)).toEqual(["r1", "own"]);
  scope.close();
});

test("an agent's own check is metered but is neither evidence nor an action", async () => {
  const codex = await upstream();
  const { scope } = await proxyFor(codex.url, 5);
  const model = createOpenAI({
    baseURL: scope.responsesUrl,
    apiKey: scope.token,
    headers: { "x-bench-purpose": "check" },
  }).responses("gpt-6.1-sol");
  await generateText({
    model,
    prompt: "Reply exactly OK.",
    providerOptions: { openai: { store: false } },
  });
  expect(scope.close()).toMatchObject({ calls: 1, environment: [], actions: [] });
});

test("only acting calls use a run's socket and the ledger times visible output", async () => {
  const codex = await upstream();
  let sends = 0;
  const { scope, ledger } = await proxyFor(codex.url, 5, {
    async agentSocket(body) {
      sends++;
      return fetch(codex.url + "/responses", { method: "POST", body });
    },
  });
  for (const check of [false, true]) {
    const response = await fetch(scope.responsesUrl + "/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer " + scope.token,
        "content-type": "application/json",
        ...(check ? { "x-bench-purpose": "check" } : {}),
      },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "Reply OK" }),
    });
    expect(response.status).toBe(200);
    await response.text();
  }
  expect(sends).toBe(1);
  const rows = await ledger();
  expect(rows.map((r) => r.transport)).toEqual(["websocket", "http"]);
  expect(rows.every((r) => r.usageReported && r.firstDeltaMs !== undefined)).toBe(true);
});

test("a rejected Live proposal incurs its own cost and the original turn goes to Terra once", async () => {
  const codex = await upstream();
  let active = true;
  const { scope, ledger } = await proxyFor(codex.url, 5, {
    live: {
      get active() {
        return active;
      },
      close() {
        active = false;
      },
      async propose() {
        active = false;
        return {
          reason: "invalid command",
          usage: { inputTokens: 500, outputTokens: 20, cachedInputTokens: 0, audioOutputTokens: 5 },
        };
      },
    },
  });
  const response = await ask(scope.responsesUrl, scope.token, {
    model: "gpt-6.1-sol",
    input: "Reply OK",
  });
  expect(response.status).toBe(200);
  await response.text();
  expect(codex.received).toHaveLength(1);
  const rows = await ledger();
  expect(rows.map((r) => r.model)).toEqual(["gemini-live-1", "gpt-6.1-sol"]);
  expect(rows[0]?.fallbackReason).toBe("invalid command");
  expect(rows[0]?.usd).toBeCloseTo((500 * 0.75 + 15 * 4.5 + 5 * 12) / 1e6, 10);
  expect(scope.close().calls).toBe(2);
});

test("Live supplies the acting command while the independent check stays on Codex", async () => {
  const codex = await upstream();
  const usage = { inputTokens: 110, cachedInputTokens: 50, outputTokens: 20 };
  const { scope, ledger } = await proxyFor(codex.url, 5, {
    live: {
      active: true,
      close() {},
      async propose() {
        return { response: asResponse({ name: "report", args: { answer: "ok" } }, usage), usage };
      },
    },
  });
  for (const check of [false, true]) {
    const response = await fetch(scope.responsesUrl + "/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer " + scope.token,
        "content-type": "application/json",
        ...(check ? { "x-bench-purpose": "check" } : {}),
      },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "Reply OK", stream: true }),
    });
    const body = await response.text();
    expect(body.includes("response.function_call_arguments.delta")).toBe(!check);
  }
  expect(codex.received).toHaveLength(1);
  const rows = await ledger();
  expect(rows.map((r) => r.model)).toEqual(["gemini-live-1", "gpt-6.1-sol"]);
  expect(rows[0]?.usd).toBeCloseTo((60 * 0.75 + 50 * 0.0375 + 20 * 4.5) / 1e6, 10);
  expect(scope.close().calls).toBe(2);
});

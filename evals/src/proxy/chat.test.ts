import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText, tool } from "ai";
import { z } from "zod";
import { SpendMeter } from "../spend-guard";
import { startProxy, type LedgerEntry } from "./proxy";

const KEY = "owner-opencode-key";
const MODEL = "glm-5.3-flash";
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

type Received = { authorization?: string; session?: string; body: Record<string, unknown> };

const usage = {
  prompt_tokens: 1_000,
  completion_tokens: 200,
  prompt_tokens_details: { cached_tokens: 400 },
};
/** What that usage costs: 600 input at $0.15, 400 cached at $0.03 and 200 output at $0.50 per million. */
const USAGE_USD = (600 * 0.15 + 400 * 0.03 + 200 * 0.5) / 1_000_000;

/**
 * A Chat Completions backend that calls `page_read` with `{"ref":"e1"}` on the first request and
 * answers "done" after, streamed when asked, or answers `error` with HTTP 200 as OpenCode can.
 */
async function upstream(options: { error?: unknown; usage?: boolean } = {}) {
  const received: Received[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    received.push({
      authorization: request.headers.authorization,
      session: z.string().optional().parse(request.headers["x-opencode-session"]),
      body,
    });
    if (options.error) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: options.error }));
      return;
    }
    const first = received.length === 1;
    const reported = options.usage === false ? {} : { usage };
    const id = `chatcmpl-${received.length}`;
    const created = Math.floor(Date.now() / 1000);
    if (body.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model: MODEL,
          choices: [
            {
              index: 0,
              finish_reason: first ? "tool_calls" : "stop",
              message: first
                ? {
                    role: "assistant",
                    content: null,
                    reasoning_content: "Read the page.",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "page_read", arguments: '{"ref":"e1"}' },
                      },
                    ],
                  }
                : { role: "assistant", content: "done" },
            },
          ],
          ...reported,
        }),
      );
      return;
    }
    const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
    const chunk = (delta: unknown, finish: string | null = null) =>
      frame({
        id,
        object: "chat.completion.chunk",
        created,
        model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(chunk({ role: "assistant", reasoning_content: "Read the page." }));
    if (first) {
      response.write(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name: "page_read", arguments: '{"ref":' },
            },
          ],
        }),
      );
      response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '"e1"}' } }] }));
      response.write(chunk({}, "tool_calls"));
    } else {
      response.write(chunk({ content: "done" }));
      response.write(chunk({}, "stop"));
    }
    if (options.usage !== false)
      response.write(frame({ id, object: "chat.completion.chunk", choices: [], usage }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  stops.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}/v1`, received };
}

async function proxyFor(url: string, cap = 5) {
  const directory = await mkdtemp(join(tmpdir(), "bench-chat-proxy-test-"));
  const ledgerPath = join(directory, "ledger.jsonl");
  const proxy = await startProxy({
    upstream: "http://127.0.0.1:9/never-called",
    chat: { upstream: url, key: KEY },
    model: MODEL,
    meter: new SpendMeter(cap),
    ledgerPath,
  });
  stops.push(() => proxy.stop());
  const scope = proxy.open(
    { run: "r1", arm: "quiet-agent", scenario: "invoice-table", repetition: 1 },
    join(directory, "trace"),
  );
  const ledger = async () =>
    (await readFile(ledgerPath, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LedgerEntry);
  return { proxy, scope, ledger, directory };
}

const tools = {
  page_read: tool({
    description: "Read the page.",
    inputSchema: z.object({ ref: z.string() }),
    execute: async () => "The page says: invoice total 42.",
  }),
};

for (const mode of ["generated", "streamed"] as const)
  test(`a ${mode} AI SDK tool loop reaches OpenCode through the proxy, metered and traced`, async () => {
    const chat = await upstream();
    const { scope, ledger, directory } = await proxyFor(chat.url);
    const model = createOpenAICompatible({
      name: "opencode",
      baseURL: scope.chatUrl,
      apiKey: scope.token,
      includeUsage: true,
    }).chatModel(MODEL);
    const request = {
      model,
      system: "Be brief.",
      prompt: "What is the invoice total?",
      tools,
      stopWhen: () => false,
      maxRetries: 0,
      providerOptions: { opencode: { reasoningEffort: "high" } },
    };
    let text: string;
    if (mode === "generated") text = (await generateText({ ...request })).text;
    else {
      const result = streamText({ ...request });
      text = await result.text;
    }
    expect(text).toBe("done");
    // The backend got the owner's key, never the arm's, one session for the run, and the body.
    expect(chat.received.map((entry) => entry.authorization)).toEqual([
      `Bearer ${KEY}`,
      `Bearer ${KEY}`,
    ]);
    expect(chat.received.map((entry) => entry.session)).toEqual(["r1", "r1"]);
    expect(chat.received[0]!.body).toMatchObject({ model: MODEL, reasoning_effort: "high" });
    if (mode === "streamed")
      expect(chat.received[0]!.body.stream_options).toEqual({ include_usage: true });
    const entries = await ledger();
    expect(entries.map((entry) => [entry.route, entry.outcome, entry.effort])).toEqual([
      ["chat", "ok", "high"],
      ["chat", "ok", "high"],
    ]);
    expect(entries[0]).toMatchObject({
      inputTokens: 1_000,
      cachedInputTokens: 400,
      outputTokens: 200,
      usageReported: true,
    });
    expect(entries[0]!.usd).toBeCloseTo(USAGE_USD, 12);
    const summary = scope.close();
    expect(summary.calls).toBe(2);
    expect(summary.usd).toBeCloseTo(2 * USAGE_USD, 12);
    expect(summary.efforts).toEqual(["high"]);
    // The task and the tool's result are what the environment showed; the reply's call is the action.
    expect(summary.environment).toEqual([
      "Be brief.",
      "What is the invoice total?",
      "The page says: invoice total 42.",
    ]);
    expect(summary.actions).toEqual([{ request: 1, calls: ['page_read {"ref":"e1"}'] }]);
    const extension = mode === "streamed" ? "sse" : "json";
    expect((await readdir(join(directory, "trace", "model"))).sort()).toEqual([
      "1-request.json",
      `1-response.${extension}`,
      "2-request.json",
      `2-response.${extension}`,
    ]);
  });

test("an agent's check runs in a session of its own and stays out of the evidence", async () => {
  const chat = await upstream();
  const { scope } = await proxyFor(chat.url);
  const response = await fetch(`${scope.chatUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${scope.token}`,
      "content-type": "application/json",
      "x-bench-purpose": "check",
    },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Is 42 right?" }] }),
  });
  expect(response.status).toBe(200);
  expect(chat.received[0]!.session).toBe("r1:checks");
  const summary = scope.close();
  expect(summary).toMatchObject({ calls: 1, environment: [], actions: [] });
});

test("an error in a 200 reply, or a reply without usage, is unmetered and held at its bound", async () => {
  for (const options of [{ error: { message: "overloaded" } }, { usage: false }]) {
    const chat = await upstream(options);
    const { scope, ledger } = await proxyFor(chat.url);
    const response = await fetch(`${scope.chatUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${scope.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Hi" }] }),
    });
    expect(response.status).toBe(200);
    await response.text();
    const [entry] = await ledger();
    expect(entry).toMatchObject({ route: "chat", outcome: "stream-error", usageReported: false });
    expect(entry!.unmeteredUsd).toBeGreaterThan(0);
    if (options.error) expect(entry!.error).toContain("overloaded");
  }
});

test("a chat request for another model is refused unsent", async () => {
  const chat = await upstream();
  const { scope } = await proxyFor(chat.url);
  const response = await fetch(`${scope.chatUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${scope.token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "Hi" }] }),
  });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain(`scope uses ${MODEL}`);
  expect(chat.received).toHaveLength(0);
});

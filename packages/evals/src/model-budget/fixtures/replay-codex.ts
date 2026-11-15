import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { z } from "zod";
import { EvalBudgetLedger } from "../ledger";
import { installEvalBudgetGate } from "../gate";
import {
  dispatchEvalModel,
  withEvalModelOwner,
} from "@quietlabs/development-support/model-budget-scope";

const [transport, scenario, directory] = z
  .tuple([z.enum(["sse", "websocket"]), z.enum(["success", "insufficient"]), z.string().min(1)])
  .parse(process.argv.slice(2));
const fixture = z
  .object({
    provenance: z.object({
      publicPrompt: z.string(),
      descriptor: z.object({
        provider: z.literal("openai-codex"),
        id: z.literal("gpt-6-luna"),
        api: z.literal("openai-codex-responses"),
        baseUrl: z.string(),
        contextWindow: z.number(),
        maxTokens: z.number(),
        cost: z.object({
          cacheWrite: z.number(),
          tiers: z.array(z.object({ cacheWrite: z.number() })),
        }),
      }),
    }),
    recordings: z.array(z.object({ transport: z.string(), events: z.array(z.json()) })),
  })
  .parse(
    JSON.parse(readFileSync(new URL("./codex-recorded-responses.json", import.meta.url), "utf8")),
  );
const recording = fixture.recordings.find((item) => item.transport === transport);
assert(recording);
const descriptor = fixture.provenance.descriptor;
const identity = {
  stateRoot: directory,
  generation: randomUUID(),
  sourceSha: "recorded-codex",
  sourceDiff: "offline",
};
const path = join(directory, "budget.sqlite");
const runtime = EvalBudgetLedger.create(path, identity, [
  {
    model: `${descriptor.provider}/${descriptor.id}`,
    api: descriptor.api,
    inputTokens: descriptor.contextWindow,
    outputTokens: descriptor.maxTokens,
    cacheWriteUsdPerMillion: Math.max(
      descriptor.cost.cacheWrite,
      ...descriptor.cost.tiers.map((t) => t.cacheWrite),
    ),
  },
]);
runtime.register({ role: "runtime", ownerId: "fixture-owner", datasetId: "fixture-dataset" });
const collector = EvalBudgetLedger.open(path, identity);
collector.register({ role: "collector" });
const runId = collector.bind(scenario === "success" ? 0.3 : 0.1);
collector.beginCase(runId, "recorded-case", []);
const completed = Promise.withResolvers<void>();
const progress = Promise.withResolvers<void>();
const settle = collector.settle.bind(collector);
collector.settle = (...args: Parameters<typeof settle>) => {
  const result = settle(...args);
  completed.resolve();
  return result;
};
const abort = new AbortController();
const timeout = Promise.withResolvers<never>();
const deadline = setTimeout(() => {
  const error = new Error("Recorded replay did not complete.");
  timeout.reject(error);
  abort.abort(error);
}, 3000);
const aborted = new Promise<never>((_, reject) => {
  abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
});
// Expected budget refusals abort the SDK too; timeout remains an independent lifetime bound.
void aborted.catch(() => {});
void timeout.promise.catch(() => {});
const failures: string[] = [];
let fetches = 0,
  sends = 0,
  connections = 0;
let releaseTerminal: (() => void) | undefined;
const terminal = recording.events.filter(
  (e) => z.object({ type: z.string() }).parse(e).type === "response.completed",
);
assert.equal(terminal.length, 1);
const intermediate = recording.events.filter(
  (e) => z.object({ type: z.string() }).parse(e).type !== "response.completed",
);
function heldBeforeDispatch() {
  const report = collector.report(runId);
  assert.equal(report.requests, 1);
  // Full272k input at the maximum cache-write quote plus128k output, before any base send.
  assert.equal(report.heldUsd, 0.132);
  assert.equal(report.spentUsd, 0);
}
const token = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64")}.invalid-signature`;
function checkAuthorization(headers: HeadersInit | undefined) {
  if (new Headers(headers).get("authorization") !== `Bearer ${token}`)
    throw new Error("SDK did not use the nonsecret fixture credential.");
}
// No base implementation can reach a native provider transport, including SDK fallback.
globalThis.fetch = Object.assign(
  async (input: Request | URL | string, init?: RequestInit) => {
    assert.equal(transport, "sse", "WebSocket must not fall back to fetch");
    assert.equal(String(input), "https://chatgpt.com/backend-api/codex/responses");
    assert.equal(init?.method, "POST");
    checkAuthorization(init?.headers);
    heldBeforeDispatch();
    fetches++;
    let bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
    if (new Headers(init?.headers).get("content-encoding") === "zstd")
      bytes = zstdDecompressSync(bytes);
    assert.equal(
      z.object({ model: z.string(), store: z.boolean() }).parse(JSON.parse(bytes.toString())).model,
      descriptor.id,
    );
    const encode = (events: typeof intermediate) =>
      new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encode(intermediate));
          releaseTerminal = () => {
            controller.enqueue(encode(terminal));
            controller.close();
          };
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
  {
    preconnect: () => {
      throw new Error("Unexpected native preconnect.");
    },
  },
);
class RecordedSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 0;
  private messageListeners = 0;
  private sent = false;
  private replayed = false;
  constructor(url: string, options?: { headers?: HeadersInit }) {
    super();
    assert.equal(transport, "websocket");
    assert.equal(url, "wss://chatgpt.com/backend-api/codex/responses");
    checkAuthorization(options?.headers);
    connections++;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
    super.addEventListener(...args);
    if (args[0] === "message") {
      this.messageListeners++;
      this.replay();
    }
  }
  send(data: string) {
    heldBeforeDispatch();
    sends++;
    assert.deepEqual(
      z.object({ type: z.string(), model: z.string(), store: z.boolean() }).parse(JSON.parse(data)),
      { type: "response.create", model: descriptor.id, store: false },
    );
    this.sent = true;
    this.replay();
  }
  private replay() {
    // First listener belongs to the meter; wait for the actual SDK parser too.
    if (!this.sent || this.messageListeners < 2 || this.replayed) return;
    this.replayed = true;
    const emit = (events: typeof intermediate) => {
      for (const e of events)
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(e) }));
    };
    releaseTerminal = () => queueMicrotask(() => emit(terminal));
    queueMicrotask(() => emit(intermediate));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
  }
}
// Install the offline protocol boundary without claiming it implements every native DOM member.
assert(Reflect.set(globalThis, "WebSocket", RecordedSocket));
const gate = installEvalBudgetGate(collector, (error) => {
  failures.push(error.message);
  abort.abort(error);
});
try {
  // Import only after the offline base transports and strict gate are installed.
  const { getBuiltinModel } = await import("@earendil-works/pi-ai/providers/all");
  const { streamSimple, closeOpenAICodexWebSocketSessions } =
    await import("@earendil-works/pi-ai/api/openai-codex-responses");
  const { normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");
  const model = getBuiltinModel("openai-codex", "gpt-6-luna");
  assert.equal(model.contextWindow, descriptor.contextWindow);
  assert.equal(model.maxTokens, descriptor.maxTokens);
  const stream = withEvalModelOwner({ kind: "judge", runId, caseId: "recorded-case" }, () =>
    dispatchEvalModel(model, abort.signal, (signal) =>
      streamSimple(
        model,
        normalizeContext({
          messages: [{ role: "user", content: fixture.provenance.publicPrompt, timestamp: 0 }],
        }),
        { apiKey: token, transport, signal, maxRetries: 0, cacheRetention: "none" },
      ),
    ),
  );
  const observed: string[] = [];
  const consume = (async () => {
    for await (const event of stream) {
      observed.push(event.type);
      if (event.type === "text_delta") progress.resolve();
    }
  })();
  try {
    if (scenario === "success") {
      await Promise.race([progress.promise, aborted]);
      heldBeforeDispatch();
      assert(releaseTerminal);
      releaseTerminal();
      await Promise.race([consume, aborted]);
      const result = await Promise.race([stream.result(), aborted]);
      await Promise.race([completed.promise, aborted]);
      assert.equal(result.stopReason, "stop");
      assert.equal(
        result.content
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join(""),
        "OK",
      );
      assert.equal(result.usage.input, 26);
      assert.equal(result.usage.output, 5);
      assert.equal(result.usage.totalTokens, 31);
      assert.equal(result.usage.cacheRead, 0);
      assert.equal(result.usage.cacheWrite, 0);
      assert(observed.includes("done"));
      assert.deepEqual(failures, []);
      assert.equal(collector.report(runId).spentUsd, 0.000006);
      assert.equal(collector.report(runId).heldUsd, 0);
      assert.equal(collector.report(runId).requests, 1);
      assert.equal(fetches, transport === "sse" ? 1 : 0);
      assert.equal(sends, transport === "websocket" ? 1 : 0);
    } else {
      await Promise.race([consume, timeout.promise]);
      const result = await Promise.race([stream.result(), timeout.promise]);
      assert(["error", "aborted"].includes(result.stopReason));
      assert(failures.some((message) => message.includes("remaining eval budget")));
      assert.equal(fetches, 0);
      assert.equal(sends, 0);
      assert.equal(collector.report(runId).requests, 0);
    }
  } finally {
    closeOpenAICodexWebSocketSessions();
  }
  console.log(
    JSON.stringify({
      verified: true,
      transport,
      scenario,
      fetches,
      sends,
      connections,
      report: collector.report(runId),
    }),
  );
} finally {
  clearTimeout(deadline);
  gate.close();
  collector.finish(runId);
  collector.endProducer();
  collector.close();
  runtime.endProducer();
  runtime.close();
}

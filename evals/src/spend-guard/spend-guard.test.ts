import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requirePaidRun } from "./index";

const guard = join(import.meta.dir, "index.ts");
const CLEF_URL = "https://api.cloudflare.com/client/v4/accounts/account/ai/run/@cf/cloudflare/clef";

/**
 * Runs a script in its own process, as a paid eval runs. `fakes` replaces `fetch` (and
 * `WebSocket`) before the guard is started, so no request leaves the machine; the script's
 * `requests` array records what reached the fake.
 */
async function runScript(fakes: string, body: string, argv: string[] = [], cap?: string) {
  const directory = await mkdtemp(join(tmpdir(), "quiet-spend-guard-"));
  const path = join(directory, "script.ts");
  await writeFile(
    path,
    `import { startPaidRun, requirePaidRun } from ${JSON.stringify(guard)};
const requests: string[] = [];
${fakes}
${body}`,
  );
  const environment = { ...process.env };
  delete environment.QUIET_MAX_SPEND_USD;
  if (cap !== undefined) environment.QUIET_MAX_SPEND_USD = cap;
  const child = Bun.spawn([process.execPath, path, ...argv], {
    env: environment,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

const fakeFetch = (response: string) =>
  `globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => { requests.push(String(input)); return ${response}; }, { preconnect: globalThis.fetch.preconnect });`;

const clefPlan = (calls: number, inputTokens: number) =>
  `{ model: "@cf/cloudflare/clef", calls: ${calls}, inputTokens: ${inputTokens}, outputTokens: 0 }`;

test("without a cap a run prints its estimate, exits non-zero and sends nothing", async () => {
  // The 2026-10-14 incident: about 15,000 Clef calls and 93.3M input tokens.
  const result = await runScript(
    fakeFetch("Response.json({})"),
    `startPaidRun({ name: "Reviewer replay", plan: [${clefPlan(15_000, 6_220)}] });
await fetch(${JSON.stringify(CLEF_URL)}, { method: "POST", body: "{}" });
console.log("sent", requests.length);`,
  );
  expect(result.code).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(
    "Reviewer replay would make ~15,000 paid calls costing about $22.37.\n" +
      "  @cf/cloudflare/clef: 15,000 calls x ~6,220 input / ~0 output tokens: about $22.37 " +
      "($0.24/M in, $0/M out; owner's Workers AI bill, 2026-10-14)\n" +
      "Agents: ask the owner before running it. To run it, pass --max-spend-usd=<cap> " +
      "(or set QUIET_MAX_SPEND_USD)",
  );
});

test("an unknown model's price is reported as unknown, and still needs the cap", async () => {
  const plan = `[{ model: "acme/mystery-9", calls: 2, inputTokens: 10, outputTokens: 10 }, { model: "jev", calls: 1000, inputTokens: 1000000, outputTokens: 5 }]`;
  const refused = await runScript("", `startPaidRun({ name: "Run", plan: ${plan} });`);
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain(
    "Run would make ~1,002 paid calls costing at least $42.00 (price unknown for acme/mystery-9).",
  );
  expect(refused.stderr).toContain(
    "acme/mystery-9: 2 calls x ~10 input / ~10 output tokens: price unknown",
  );
  const capped = await runScript(
    "",
    `startPaidRun({ name: "Run", plan: ${plan} }); console.log("started");`,
    ["--max-spend-usd=1"],
  );
  expect(capped.code).toBe(0);
  expect(capped.stdout).toBe("started\n");
  expect(capped.stderr).toContain("The estimate is above the $1.00 cap");
  expect(capped.stderr).toContain("unknown price are metered at $20.00/M input");
});

test("the cap comes from the flag before the environment, and must be a positive amount", async () => {
  const start = `startPaidRun({ name: "Run", plan: [${clefPlan(1, 1)}] });`;
  const fromFlag = await runScript("", start, ["--max-spend-usd", "2.5"], "9");
  expect(fromFlag.stderr).toContain("Spend cap: $2.50.");
  const fromEnvironment = await runScript("", start, [], "4");
  expect(fromEnvironment.stderr).toContain("Spend cap: $4.00.");
  const nonsense = await runScript("", start, ["--max-spend-usd=lots"]);
  expect(nonsense.code).not.toBe(0);
  expect(nonsense.stderr).toContain(
    '--max-spend-usd must be a positive number of US dollars, not "lots".',
  );
  const zero = await runScript("", start, [], "0");
  expect(zero.code).not.toBe(0);
});

test("a capped run stops before the call that would cross the cap and prints its spend", async () => {
  // Clef reports no usage, so each call counts at a token per three bytes of request:
  // a 3 MB state is about a million tokens, $0.24.
  const result = await runScript(
    fakeFetch("Response.json({ success: true, result: { answers: {} } })"),
    `startPaidRun({ name: "Replay", plan: [${clefPlan(10, 1_000_000)}] });
const body = JSON.stringify({ state: "x".repeat(3_000_000) });
for (let call = 0; call < 10; call++) {
  await fetch(${JSON.stringify(CLEF_URL)}, { method: "POST", body });
  console.log("sent", requests.length);
}`,
    ["--max-spend-usd=2"],
  );
  expect(result.code).toBe(3);
  expect(result.stdout.trim().split("\n").at(-1)).toBe("sent 8");
  expect(result.stderr).toContain(
    "The next @cf/cloudflare/clef call (up to $0.24) would take this run past its $2.00 spend cap. Stopping.\n" +
      "Paid spend: $1.92 over 8 calls (cap $2.00).\n" +
      "  @cf/cloudflare/clef: 8 calls, 8,000,032 input / 0 output tokens, $1.92 (8 calls at their estimate)",
  );
  expect(result.stderr.match(/Paid spend:/gu)).toHaveLength(1);
});

const anthropicFetch = (outputTokens: number) =>
  fakeFetch(`Response.json({ usage: { input_tokens: 10, output_tokens: ${outputTokens} } })`);
const opusRequest = `fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 29000 }) }).then((response) => response.text())`;

test("a call that reports far more usage than usual cannot take the run past its cap", async () => {
  // Each call may write 29,000 output tokens ($0.58) and writes 20,000 ($0.40): the third would
  // cross $1.00 if it wrote as much, so it is never sent.
  const result = await runScript(
    anthropicFetch(20_000),
    `startPaidRun({ name: "Run", plan: [] });
for (let call = 0; call < 5; call++) {
  await ${opusRequest};
  console.log("sent", requests.length);
}`,
    ["--max-spend-usd=1"],
  );
  expect(result.code).toBe(3);
  expect(result.stdout.trim().split("\n").at(-1)).toBe("sent 2");
  expect(result.stderr).toContain(
    "The next claude-opus-5-5 call (up to $0.58) would take this run past its $1.00 spend cap. Stopping.\n" +
      "Paid spend: $0.80 over 2 calls (cap $1.00).",
  );
});

test("parallel calls wait for room under the cap instead of stopping the run", async () => {
  // Two calls reserve $1.16 of $1.50; the third waits until the first settles at $0.20.
  const result = await runScript(
    anthropicFetch(10_000),
    `startPaidRun({ name: "Run", plan: [] });
await Promise.all([${opusRequest}, ${opusRequest}, ${opusRequest}]);
console.log("sent", requests.length);`,
    ["--max-spend-usd=1.5"],
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("sent 3\n");
  expect(result.stderr).toContain("Paid spend: $0.60 over 3 calls (cap $1.50).");
});

test("a call aborted while it waits for room is never sent or counted", async () => {
  // The first call holds $0.58 of $1.00, so the second waits, and is aborted before it fits.
  const result = await runScript(
    `globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  init?.signal?.throwIfAborted();
  requests.push(String(input));
  await Bun.sleep(20);
  return Response.json({ usage: { input_tokens: 10, output_tokens: 10000 } });
}, { preconnect: globalThis.fetch.preconnect });`,
    `startPaidRun({ name: "Run", plan: [] });
const body = JSON.stringify({ model: "claude-opus-5-5", max_tokens: 29000 });
const send = (signal?: AbortSignal) => fetch("https://api.anthropic.com/v1/messages", { method: "POST", body, signal }).then((response) => response.text());
const abort = new AbortController();
const first = send();
const second = send(abort.signal).catch((error) => error.name);
await Bun.sleep(1);
abort.abort();
await first;
console.log("sent", requests.length, await second);`,
    ["--max-spend-usd=1"],
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("sent 1 AbortError\n");
  expect(result.stderr).toContain("Paid spend: $0.20 over 1 call (cap $1.00).");
});

test("a capped run meters the usage each provider reports and prints the spend on exit", async () => {
  const responses = {
    "api.typesafe.ai": `Response.json({ answers: {}, usage: { input_tokens: 1000000, output_tokens: 7 } })`,
    "api.cloudflare.com": `Response.json({ success: true, result: { usage: { prompt_tokens: 1000000, completion_tokens: 0 } } })`,
    "generativelanguage.googleapis.com": `Response.json({ usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400, thoughtsTokenCount: 600 } })`,
    "api.anthropic.com": `new Response(['data: {"type":"message_start","message":{"usage":{"input_tokens":900,"output_tokens":1}}}', 'data: {"type":"message_delta","usage":{"output_tokens":40}}', "data: [DONE]"].join("\\n"))`,
    "openrouter.ai": `Response.json({ usage: { prompt_tokens: 1000, completion_tokens: 1000 } })`,
    "example.com": `new Response("page")`,
  };
  const result = await runScript(
    `globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
  requests.push(String(input));
  const host = new URL(String(input)).hostname;
  ${Object.entries(responses)
    .map(([host, response]) => `if (host === ${JSON.stringify(host)}) return ${response};`)
    .join("\n  ")}
  throw new Error("unexpected " + host);
}, { preconnect: globalThis.fetch.preconnect });`,
    `const run = startPaidRun({ name: "Run", plan: [] });
const post = async (url: string, body: unknown) => (await fetch(url, { method: "POST", body: JSON.stringify(body) })).text();
await post("https://api.typesafe.ai/v1/systemone", { model: "jev-latest" });
await post(${JSON.stringify(CLEF_URL)}, {});
await post("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {});
await post("https://api.anthropic.com/v1/messages", { model: "claude-sonnet-5-5" });
await post("https://openrouter.ai/api/v1/chat/completions", { model: "acme/mystery-9", max_tokens: 1000 });
await post("https://example.com/", {});
await fetch("https://api.typesafe.ai/v1/models");
run.charge({ model: "openai-codex/gpt-6-luna", calls: 2, inputTokens: 50000, outputTokens: 5000 });
await Bun.sleep(10);
console.log("sent", requests.length);`,
    ["--max-spend-usd=5"],
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("sent 7\n");
  const summary = result.stderr.slice(result.stderr.indexOf("Paid spend:"));
  expect(summary).toBe(
    [
      "Paid spend: $0.40 over 7 calls (cap $5.00).",
      "  jev-latest: 1 call, 1,000,000 input / 7 output tokens, $0.042",
      "  @cf/cloudflare/clef: 1 call, 1,000,000 input / 0 output tokens, $0.24",
      "  gemini-3.8-flash: 1 call, 1,000 input / 1,000 output tokens, $0.0045",
      "  claude-sonnet-5-5: 1 call, 900 input / 40 output tokens, $0.0022",
      "  acme/mystery-9: 1 call, 1,000 input / 1,000 output tokens, $0.095 (price unknown)",
      "  openai-codex/gpt-6-luna: 2 calls, 100,000 input / 10,000 output tokens, $0.015 (2 calls at their estimate)",
      "",
    ].join("\n"),
  );
});

/** A Codex socket that answers each request, a microtask later, with 2,000 input and 500 output tokens. */
const fakeSocket = `class FakeSocket extends EventTarget {
  constructor(readonly url: string) { super(); }
  send(data: string) {
    requests.push(data);
    const usage = { input_tokens: 2000, output_tokens: 500 };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.completed", response: { usage } }) })));
  }
}
// @ts-expect-error The fake stands in for the global WebSocket class.
globalThis.WebSocket = FakeSocket;`;

test("a capped run meters Codex requests sent over a WebSocket", async () => {
  const result = await runScript(
    fakeSocket,
    `startPaidRun({ name: "Run", plan: [] });
const socket = new WebSocket("wss://chatgpt.com/backend-api/codex/responses");
const request = JSON.stringify({ type: "response.create", model: "gpt-6.1-sol", input: "hi", max_output_tokens: 2000 });
for (let call = 0; call < 5; call++) {
  socket.send(request);
  await Bun.sleep(1);
  console.log("sent", requests.length);
}`,
    [],
    "0.04",
  );
  // Each request settles at $0.009; a request is reserved at its 2,000-token output limit ($0.02)
  // until its completion reports usage, so the fourth would cross $0.04.
  expect(result.code).toBe(3);
  expect(result.stdout.trim().split("\n").at(-1)).toBe("sent 3");
  expect(result.stderr).toContain("Paid spend: $0.027 over 3 calls (cap $0.04).");
  expect(result.stderr).toContain("gpt-6.1-sol: 3 calls, 6,000 input / 1,500 output tokens");
});

test("a capped run meters a Codex request whose body is zstd-compressed under its own model", async () => {
  // Codex's SSE fallback, used when its WebSocket fails, compresses the request body.
  const result = await runScript(
    fakeFetch(
      `new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":2000,"output_tokens":500}}}\\n\\n')`,
    ),
    `import { zstdCompressSync } from "node:zlib";
startPaidRun({ name: "Run", plan: [] });
const body = zstdCompressSync(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", max_output_tokens: 2000 }));
const response = await fetch("https://chatgpt.com/backend-api/codex/responses", { method: "POST", headers: { "content-encoding": "zstd" }, body });
await response.text();
await Bun.sleep(10);
console.log("sent", requests.length);`,
    [],
    "0.04",
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("sent 1\n");
  expect(result.stderr).toContain("Paid spend: $0.009 over 1 call (cap $0.04).");
  expect(result.stderr).toContain("gpt-6.1-sol: 1 call, 2,000 input / 500 output tokens");
});

test("a socket request waits for room under the cap, and the socket's later messages wait behind it", async () => {
  // The first request reserves $0.02 of $0.035; the second fits once the first settles at $0.009.
  const result = await runScript(
    fakeSocket,
    `startPaidRun({ name: "Run", plan: [] });
const socket = new WebSocket("wss://chatgpt.com/backend-api/codex/responses");
for (const input of ["one", "two"])
  socket.send(JSON.stringify({ type: "response.create", model: "gpt-6.1-sol", input, max_output_tokens: 2000 }));
socket.send(JSON.stringify({ type: "ping" }));
await Bun.sleep(5);
console.log(requests.map((request) => JSON.parse(request).input ?? JSON.parse(request).type).join(" "));`,
    [],
    "0.035",
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("one two ping\n");
  expect(result.stderr).toContain("Paid spend: $0.018 over 2 calls (cap $0.035).");
});

test("a paid client refuses to work outside a guarded run", () => {
  expect(() => requirePaidRun("Clef over Workers AI REST")).toThrow(
    "Clef over Workers AI REST makes paid calls, and this process has not started a guarded run.",
  );
});

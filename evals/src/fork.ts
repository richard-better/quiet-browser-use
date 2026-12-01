/**
 * Forks a recorded `quiet-agent` run at one of its steps: sends the model request the agent made
 * there again, a few times, and shows what the model decides each time beside what it decided in
 * the run. With `--prompt=current` the request's system prompt and tool definitions are this
 * checkout's, so a prompt or tool-description change is tried on the exact page and history the
 * run had, in seconds and for cents, before any batch.
 *
 *   mise run bench:fork -- <batch>/runs/<run> --step=12 --samples=5 --prompt=current --max-spend-usd=0.50
 *
 * `--step` counts the agent's own requests from 1 (its checks' requests are left out); without it
 * the run's last one is forked. The calls go through the benchmark proxy, so they are metered,
 * capped and recorded like a run's: each fork writes `<run>/forks/<time>-step<k>/`.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createBrowserAgent } from "@quietlabs/browser-actions/agent";
import { startTestBrowserService } from "@quietlabs/browser/testing/service";
import { approveOn, authorizedOrigin } from "./arms/quiet-agent";
import { quietAgentModel } from "./arms/agent-model";
import { ChatReply, chatRequest, dialectOf, OPENCODE_GO_BASE_URL } from "./chat/protocol";
import type { ChatRequest } from "./chat/protocol";
import { startFakeCodex } from "./fake-codex/server";
import type { Policy } from "./fake-codex/policy";
import { appendLedgerRow } from "./ledger-table";
import { readOpenCodeKey } from "./opencode-key";
import { startProxy } from "./proxy/proxy";
import { SpendMeter, spendCapOption, startPaidRun } from "./spend-guard";

/** The checkout's root. */
const ROOT = resolve(import.meta.dir, "../..");

/** The agent's own requests in a run, in order: those that offer tools. Checks offer none. */
export async function agentRequests(run: string) {
  const directory = join(run, "model");
  const numbers = (await readdir(directory))
    .map((name) => /^(\d+)-request\.json$/u.exec(name)?.[1])
    .filter((number) => number !== undefined)
    .map(Number)
    .toSorted((a, b) => a - b);
  const requests: { number: number; body: ChatRequest }[] = [];
  for (const number of numbers) {
    const body = chatRequest.parse(
      JSON.parse(await readFile(join(directory, `${number}-request.json`), "utf8")),
    );
    if (Array.isArray(body.tools) && body.tools.length) requests.push({ number, body });
  }
  return requests;
}

/**
 * What one reply decided: its tool calls as `name args`, or its text when it called none. A
 * streamed reply (the agent's own, recorded as `.sse`) is read from its chunks, a whole one (a
 * fork's) from its message.
 */
export function decisionOf(text: string, streamed = false) {
  const reply = new ChatReply();
  if (streamed) {
    reply.push(new TextEncoder().encode(text));
    reply.end();
  } else reply.whole(text);
  const calls = reply.toolCalls();
  if (calls.length) return calls;
  const content = streamed
    ? text
        .split("\n")
        .flatMap((line) => {
          if (!line.startsWith("data: {")) return [];
          const delta = z
            .object({
              choices: z.array(z.object({ delta: z.object({ content: z.string().nullish() }) })),
            })
            .safeParse(JSON.parse(line.slice(6))).data?.choices[0]?.delta.content;
          return delta ? [delta] : [];
        })
        .join("")
    : z
        .object({
          choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })),
        })
        .safeParse(JSON.parse(text)).data?.choices[0]?.message.content;
  return [`(text) ${content ?? ""}`.trim()];
}

/** The decision a run's recorded reply to request `number` made, streamed or whole. */
async function recordedDecision(run: string, number: number) {
  const base = join(run, "model", `${number}-response`);
  const streamed = await readFile(`${base}.sse`, "utf8").catch(() => undefined);
  return streamed === undefined
    ? decisionOf(await readFile(`${base}.json`, "utf8"))
    : decisionOf(streamed, true);
}

/**
 * This checkout's system prompt and tool definitions, as the agent would send them for `task`:
 * the agent is started on a blank page and its first request is kept and refused, so nothing is
 * paid and nothing on the web is opened.
 */
export async function currentPrompt(options: { task: string; model: string; maxSteps: number }) {
  let captured: ChatRequest | undefined;
  const capture = async (_url: string | URL | Request, init?: RequestInit) => {
    captured ??= chatRequest.parse(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ error: { message: "Captured." } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  const stateDirectory = await mkdtemp(join(tmpdir(), "quiet-fork-"));
  const service = await startTestBrowserService({
    stateDirectory,
    identities: ["temporary"],
    headless: true,
  });
  try {
    const origin = authorizedOrigin(options.task);
    const model = quietAgentModel({
      apiUrl: "http://capture.invalid/v1",
      token: "capture",
      model: options.model,
      reasoningEffort: "high",
      promptCacheKey: "capture",
      fetch: capture as typeof fetch,
    });
    await createBrowserAgent({
      model,
      browser: service.capability("fork"),
      task: options.task,
      maxSteps: options.maxSteps,
      ...(origin
        ? { access: "owner" as const, approveStep: approveOn(origin) }
        : { access: "public" as const }),
    }).run({ signal: AbortSignal.timeout(60_000) }).result;
  } finally {
    await service.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
  if (!captured) throw new Error("The agent made no model request to take its prompt from.");
  const system = captured.messages.find((message) => message.role === "system");
  if (!system) throw new Error("The agent's request has no system message.");
  const tools = captured.tools;
  if (!Array.isArray(tools) || !tools.length)
    throw new Error("The agent's request offers no tools.");
  return { system, tools };
}

/** The request with this checkout's system prompt and tools in place of the recorded ones. */
export function withPrompt(
  body: ChatRequest,
  prompt: Awaited<ReturnType<typeof currentPrompt>>,
): ChatRequest {
  return {
    ...body,
    messages: body.messages.map((message) => (message.role === "system" ? prompt.system : message)),
    tools: prompt.tools,
  };
}

/** The task as the agent was given it: the run's first user message, less the page it opened on. */
const taskOf = (body: ChatRequest) => {
  const first = body.messages.find((message) => message.role === "user")?.content;
  const text = typeof first === "string" ? first : JSON.stringify(first ?? "");
  return text.split("\n\n")[0]!;
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      step: { type: "string" },
      samples: { type: "string", default: "3" },
      prompt: { type: "string", default: "recorded" },
      upstream: { type: "string", default: "live" },
      ...spendCapOption,
    },
    strict: true,
  });
  const run = resolve(z.string({ error: "Name a run directory." }).parse(positionals[0]));
  const samples = z.coerce.number().int().min(1).max(20).parse(values.samples);
  const promptSource = z.enum(["recorded", "current"]).parse(values.prompt);
  const upstream = z.enum(["live", "fake"]).parse(values.upstream);
  const manifest = z
    .object({ model: z.string(), maxSteps: z.number().int().optional() })
    .parse(JSON.parse(await readFile(join(run, "..", "..", "manifest.json"), "utf8")));
  if (dialectOf(manifest.model) !== "chat")
    throw new Error(`${run} ran ${manifest.model}; forking reads Chat Completions runs only.`);
  const requests = await agentRequests(run);
  if (!requests.length) throw new Error(`${run} has no recorded agent requests.`);
  const step = z.coerce
    .number()
    .int()
    .min(1)
    .max(requests.length)
    .parse(values.step ?? requests.length);
  const forked = requests[step - 1]!;
  const recorded = await recordedDecision(run, forked.number);
  const body =
    promptSource === "current"
      ? withPrompt(
          forked.body,
          await currentPrompt({
            task: taskOf(forked.body),
            model: manifest.model,
            maxSteps: manifest.maxSteps ?? 40,
          }),
        )
      : forked.body;
  // Asked whole, which a stream's options do not apply to.
  const { stream_options: _streamOptions, ...whole } = body as ChatRequest & {
    stream_options?: unknown;
  };
  const text = JSON.stringify({ ...whole, stream: false });
  let spendSummary = () => "No model calls were made.";

  const paidRun = startPaidRun({
    name: `Fork of ${run.split("/").at(-1)} at step ${step} (${samples} samples${upstream === "fake" ? ", fake backend" : ""})`,
    plan: [
      {
        model: manifest.model,
        calls: samples,
        inputTokens: Math.ceil(Buffer.byteLength(text) / 3),
        outputTokens: 4_000,
      },
    ],
    managed: { install: () => () => {}, summary: () => spendSummary() },
  });
  const meter = new SpendMeter(paidRun.cap);
  spendSummary = () => meter.summary();
  const fake =
    upstream === "fake"
      ? await startFakeCodex({
          credential: { access: "fake-fork", accountId: "fake-account" },
          policy: forkPolicy,
        })
      : undefined;
  const key = fake ? "fake-fork" : await readOpenCodeKey(join(ROOT, ".env"));
  const output = join(
    run,
    "forks",
    `${new Date().toISOString().replaceAll(":", "-")}-step${step}${promptSource === "current" ? "-current" : ""}`,
  );
  await mkdir(output, { recursive: true, mode: 0o700 });
  const proxy = await startProxy({
    upstream: "http://codex.invalid",
    chat: { upstream: fake?.chatUrl ?? OPENCODE_GO_BASE_URL, key },
    model: manifest.model,
    meter,
    ledgerPath: join(output, "ledger.jsonl"),
  });
  try {
    const decisions = await Promise.all(
      Array.from({ length: samples }, async (_, index) => {
        const scope = proxy.open(
          { run: `fork-${index + 1}`, arm: "quiet-agent", scenario: "fork", repetition: index + 1 },
          join(output, `sample-${index + 1}`),
        );
        const response = await fetch(`${scope.chatUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${scope.token}`, "content-type": "application/json" },
          body: text,
        });
        const reply = await response.text();
        scope.close();
        return response.ok
          ? decisionOf(reply)
          : [`(error ${response.status}) ${reply.slice(0, 300)}`];
      }),
    );
    const result = {
      run,
      step,
      request: forked.number,
      prompt: promptSource,
      recorded,
      samples: decisions,
      spentUsd: meter.spent,
    };
    await writeFile(join(output, "fork.json"), JSON.stringify(result, null, 2) + "\n", {
      mode: 0o600,
    });
    const clip = (call: string) => (call.length > 240 ? `${call.slice(0, 240)}...` : call);
    console.log(
      `Step ${step} of ${requests.length} (request ${forked.number}), ${promptSource} prompt.`,
    );
    console.log(`Recorded: ${recorded.map(clip).join(" ; ")}`);
    decisions.forEach((decision, index) =>
      console.log(`Sample ${index + 1}: ${decision.map(clip).join(" ; ")}`),
    );
    console.log(`Written to ${output}.`);
    // A fork's spend counts against the budget its model's calls are paid from.
    if (!fake && meter.spent > 0)
      await appendLedgerRow(join(ROOT, "evals/ledger-opencode-go.md"), {
        label: `\`${relative(ROOT, output)}\` (fork)`,
        runs: samples,
        spent: meter.spent,
      });
  } finally {
    await proxy.stop();
    await fake?.stop();
    paidRun.close();
  }
}

/** The fake backend's answer to a fork: it names the last tool result it was shown. */
const forkPolicy: Policy = (view) => ({
  call: { name: "page_find", arguments: { text: `after ${view.outputs.length} results` } },
});

if (import.meta.main) await main();

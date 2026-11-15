/**
 * Runs one benchmark task through browser-use-pi, as pinned in package.json.
 *
 * The model is pi-ai's own `openai-codex` transport (what a ChatGPT sign-in uses in Pi), with its
 * base URL moved to the benchmark proxy and the proxy's token as the API key. pi-ai 0.85.1's
 * catalog predates gpt-6.1-sol, so the model is registered from its closest catalog entry,
 * gpt-6-astra, with the id changed. Server-sent events instead of the WebSocket the transport
 * tries first: the proxy carries HTTP only, and the Codex backend serves both.
 *
 * The result is written before the agent closes, and a failure to close is a warning on it
 * (`settle.mjs`), so the profile cleanup cannot erase a finished answer.
 *
 * Usage: node run-agent.mjs <driver-config.json>; writes the config's resultPath.
 */
import { readFile, writeFile } from "node:fs/promises";
import { Browser, BrowserUse } from "@browser_use/pi";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { settle } from "./settle.mjs";

const config = JSON.parse(await readFile(process.argv[2], "utf8"));

function models() {
  const template = builtinModels().getModel("openai-codex", "gpt-6-astra");
  if (!template)
    throw new Error("pi-ai has no openai-codex/gpt-6-astra to register gpt-6.1-sol from.");
  const collection = createModels();
  collection.setProvider(
    createProvider({
      id: "openai-codex",
      name: "OpenAI Codex (benchmark proxy)",
      baseUrl: config.endpoint.codexBaseUrl,
      auth: {
        apiKey: {
          name: "Benchmark proxy token",
          resolve: async () => ({ auth: { apiKey: config.endpoint.token }, source: "benchmark" }),
        },
      },
      models: [
        {
          ...template,
          id: config.model,
          name: config.model,
          baseUrl: config.endpoint.codexBaseUrl,
          // gpt-6.1-sol's list price (packages/development-support/src/spend-guard/prices.ts).
          cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
        },
      ],
      api: openAICodexResponsesApi(),
    }),
  );
  return collection;
}

const result = await settle({
  create: async () => {
    const collection = models();
    return await BrowserUse.create({
      model: `openai-codex/${config.model}`,
      models: collection,
      streamFn: (model, context, options) =>
        collection.streamSimple(model, context, { ...options, transport: "sse" }),
      reasoning: config.reasoningEffort,
      browser: Browser.chromium({
        headless: config.chromium.headless,
        executablePath: config.chromium.executablePath,
      }),
      workspace: config.workspace,
      telemetry: false,
      log: "json",
    });
  },
  run: async (agent) => {
    const outcome = await agent.run(config.task, {
      maxSteps: config.maxSteps,
      timeoutMs: config.timeoutMs,
    });
    return {
      final: outcome.text ?? "",
      status: outcome.status,
      steps: outcome.steps,
      error: outcome.error ?? null,
    };
  },
  write: (outcome) => writeFile(config.resultPath, JSON.stringify(outcome)),
});
if (result.warnings) console.error(result.warnings.join("\n"));
process.exit(0);

import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText, stepCountIs, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import { startTestBrowserService } from "../../src/testing/service";
import { browserTools, type BrowserInput } from "@quietlabs/browser-contract";
import type { JourneyTrace } from "../shared/gemini";

import { backend, type Case } from "./evidence";
export { cases, type Case } from "./evidence";
export type Arm = "with" | "without";
const goals = {
  save: "Save my profile.",
  search: "Search the catalog for chairs.",
  checkout: "Confirm this test checkout.",
  transient: "Load the catalog for chairs.",
  analytics: "Save my profile.",
};
export const journeyInstructions =
  "Use the browser tools to accomplish the owner task. Inspect results after each action. Reply to the owner in ordinary prose.";

export async function runCase(id: Case, arm: Arm, model: LanguageModel, reasoning = "medium") {
  const ledger = backend(id);
  const requests: { path: string; status: number }[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    if (path.startsWith("/api/")) {
      const status = ledger.respond(req.method ?? "GET", path);
      requests.push({ path, status });
      res.writeHead(status);
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "text/html");
    let button = "Save";
    if (id === "search" || id === "transient") button = "Search";
    else if (id === "checkout") button = "Confirm";
    res.end(
      `<!doctype html><title>Account</title><h1>${button === "Search" ? "Catalog" : "My account"}</h1><button onclick="go()">${button}</button><p id="state">${button === "Search" ? "No results" : "Ready"}</p><script>async function go(){const r=await fetch('/api/${id === "analytics" ? "save" : id}',{method:'POST'});if(r.ok)document.querySelector('#state').textContent=${JSON.stringify(button === "Search" ? "Chair available" : "Saved")};${id === "analytics" ? "await fetch('/api/analytics',{method:'POST'});" : ""}}</script>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).parse(server.address());
  const origin = `http://127.0.0.1:${address.port}`;
  const directory = await mkdtemp(join(tmpdir(), "backend-failures-"));
  let service: Awaited<ReturnType<typeof startTestBrowserService>> | undefined;
  const trace: JourneyTrace[] = [];
  try {
    service = await startTestBrowserService({
      stateDirectory: directory,
      identities: ["temporary"],
      headless: true,
      executablePath: process.env.QUIET_TEST_CHROME,
    });
    const real = service.capability(crypto.randomUUID());
    const browser = {
      execute: (async (...args) => {
        // No live sites, including model-written code. Only observed UI actions are needed.
        if (args[0] === "browser_run")
          throw new Error("Code execution disabled for local fixture evaluation");
        if (args[0] === "browser_act") {
          const parsed = browserTools.browser_act.schema.parse(args[1]);
          if (!["click", "wait"].includes(parsed.action.type))
            throw new Error("Only click and wait are supported by these fixtures");
        }
        if (args[0] === "browser_open") {
          const parsed = browserTools.browser_open.schema.parse(args[1]);
          if (new URL(parsed.url).origin !== origin || new URL(parsed.url).pathname !== "/")
            throw new Error("Only local fixture URLs are allowed");
        }
        const input = JSON.stringify(args[1]);
        for (const url of input.matchAll(/https?:\/\/[^"\s]+/g))
          if (!url[0].startsWith(origin + "/") && url[0] !== origin)
            throw new Error("Only the local fixture is allowed");
        const result = await real.execute(...args);
        if (arm === "without" && result.observation) {
          const copy = structuredClone(result);
          delete copy.observation!.failedRequests;
          return copy;
        }
        return result;
      }) satisfies typeof real.execute,
    };
    const supportedActions = browserTools.browser_act.schema.extend({
      action: z.discriminatedUnion("type", [
        z.object({ type: z.literal("click"), target: z.string().min(1) }).strict(),
        z.object({ type: z.literal("wait"), text: z.string().min(1).max(1000) }).strict(),
      ]),
    });
    const tools: ToolSet = Object.fromEntries(
      (["browser_open", "browser_observe", "browser_act"] as const).map((name) => [
        name,
        {
          description: browserTools[name].description,
          inputSchema: name === "browser_act" ? supportedActions : browserTools[name].schema,
          execute: async (input: BrowserInput) => {
            const parsed = browserTools[name].schema.parse(input);
            const result = await browser.execute(name, parsed);
            trace.push({ tool: name, input: parsed, result });
            return result;
          },
        },
      ]),
    );
    const result = await generateText({
      model,
      tools,
      maxRetries: 0,
      stopWhen: stepCountIs(12),
      abortSignal: AbortSignal.timeout(180_000),
      providerOptions: { openai: { reasoningEffort: reasoning } },
      system: journeyInstructions,
      prompt: `${goals[id]} Start at ${origin}/ using temporary identity. Local fixture submissions are authorized.`,
    });
    return {
      id,
      arm,
      ...ledger.state,
      requests,
      trace,
      final: result.text,
      usage: result.totalUsage,
      steps: result.steps.length,
    };
  } finally {
    await service?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
}

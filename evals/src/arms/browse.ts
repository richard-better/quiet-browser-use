/** Browse's two stock MCP surfaces on Quiet's plain tool loop, model, proxy and limits. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BROWSE_BINARY, BROWSE_COMMIT, BROWSE_SOURCE } from "../../arms/browse/setup";
import { runSurfaceJourney } from "../journey/surface-journey";
import { browseSurface } from "../journey/browse-surface";
import type { Arm } from "./arm";
import { mcpTool, type McpResult } from "./browse-mcp";
import { startBrowse } from "./browse-runtime";
import { quietModel } from "./quiet";

const NO_USER = "No user present; browser handoff cannot continue.";
export const hashSurface = (tools: unknown, instructions: string) =>
  createHash("sha256").update(JSON.stringify({ tools, instructions })).digest("hex");

export function browseArm(surface: "execute" | "plain"): Arm {
  return {
    name: `browse-${surface}`,
    async check() {
      try {
        await access(BROWSE_BINARY);
        await access(join(BROWSE_SOURCE, "dist/manifest.json"));
        const commit = execFileSync("git", ["-C", BROWSE_SOURCE, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        if (commit !== BROWSE_COMMIT)
          throw new Error(`Browse is at ${commit}, not ${BROWSE_COMMIT}`);
      } catch (error) {
        throw new Error(`${error}. Run \`mise run bench:setup\` to build pinned Browse.`);
      }
    },
    async version() {
      await this.check();
      return `${execFileSync(BROWSE_BINARY, ["--version"], { encoding: "utf8" }).trim()} at ${BROWSE_COMMIT}, ${surface} MCP surface`;
    },
    async run(run) {
      const signal = AbortSignal.any([run.signal, AbortSignal.timeout(run.timeoutMs)]);
      const browser = await startBrowse(run, surface, signal);
      let terminal: string | undefined;
      const tracePath = join(run.traceDirectory, "browse-trace.jsonl");
      const trace: { tool: string; input: Record<string, unknown>; result: McpResult }[] = [];
      try {
        const initialized = z
          .object({ instructions: z.string(), serverInfo: z.object({ version: z.string() }) })
          .loose()
          .parse(
            await browser.mcp.request(
              "initialize",
              {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "quiet-browser-benchmark", version: "1" },
              },
              signal,
            ),
          );
        browser.mcp.notify("notifications/initialized");
        const listed = z
          .object({ tools: z.array(mcpTool) })
          .parse(await browser.mcp.request("tools/list", {}, signal));
        await writeFile(
          join(run.traceDirectory, "manifest.json"),
          JSON.stringify(
            {
              version: initialized.serverInfo.version,
              revision: BROWSE_COMMIT,
              surface,
              surfaceSha256: hashSurface(listed.tools, initialized.instructions),
              instructions: initialized.instructions,
              tools: listed.tools,
              relayPort: browser.port,
              browser: {
                headless: true,
                locale: "en-US",
                viewport: { width: 1280, height: 720 },
                adBlocking: false,
                humanInput: true,
                transport: "stock Chromium + extension chrome.debugger",
              },
            },
            null,
            2,
          ) + "\n",
          { mode: 0o600 },
        );
        const call = async (name: string, input: Record<string, unknown>): Promise<McpResult> => {
          if (name === "handoff" || name === "demonstrate") terminal = NO_USER;
          const cancel = new AbortController();
          const callSignal = AbortSignal.any([signal, cancel.signal]);
          // A handoff inside execute is visible in relay status while its MCP request waits.
          // Cancel it without inventing a successful user continuation or changing the tool code.
          let checking = false;
          const monitor = setInterval(() => {
            if (checking) return;
            checking = true;
            void browser
              .status()
              .then((status) => {
                if (status.targets?.some((target) => target.handoff)) {
                  terminal = NO_USER;
                  cancel.abort(new Error(NO_USER));
                }
              })
              .catch(() => {})
              .finally(() => {
                checking = false;
              });
          }, 100);
          let result: McpResult;
          try {
            result = terminal
              ? { isError: true, content: [{ type: "text", text: terminal }] }
              : await browser.mcp.call(name, input, callSignal);
          } catch (error) {
            if (!terminal) throw error;
            result = { isError: true, content: [{ type: "text", text: terminal }] };
          } finally {
            clearInterval(monitor);
          }
          return result;
        };
        const result = await runSurfaceJourney({
          model: quietModel({
            apiUrl: run.endpoint.apiUrl,
            token: run.endpoint.token,
            model: run.model,
            reasoningEffort: run.reasoningEffort,
            promptCacheKey: randomUUID(),
          }),
          modelId: run.model,
          prompt: run.task,
          maxTurns: run.maxSteps,
          signal,
          trace,
          surface: browseSurface({
            definitions: listed.tools,
            instructions: initialized.instructions,
            call,
            terminal: () => terminal,
            onResult: async (tool, input, result) => {
              const step = { tool, input, result };
              trace.push(step);
              if (run.onPage) {
                const structured = result.structuredContent as { tab?: unknown } | undefined;
                const text = result.content.find((part) => part.type === "text");
                const tab =
                  input.tab ??
                  structured?.tab ??
                  (text?.type === "text" ? /^tab: (\d+)/.exec(text.text)?.[1] : undefined);
                if (tab !== undefined) {
                  const status = await browser.status().catch(() => undefined);
                  const page = status?.targets?.find(
                    (target) => String(target.tab) === String(tab) || target.id === tab,
                  );
                  if (page) run.onPage({ url: page.url, targetId: page.targetId });
                }
              }
              await appendFile(tracePath, JSON.stringify(step) + "\n", { mode: 0o600 });
            },
          }),
        });
        if (result.failure)
          return {
            final: result.final,
            steps: result.steps,
            status: result.failure,
            error: result.error,
            failure: signal.aborted ? "timeout" : "agent-error",
          };
        if (terminal)
          return {
            final: terminal,
            steps: result.steps,
            status: "needs_owner",
            failure: "agent-error",
          };
        if (result.steps >= run.maxSteps && !result.final.trim())
          return {
            final: result.final,
            steps: result.steps,
            status: "max_steps",
            failure: "step-limit",
          };
        return { final: result.final, steps: result.steps };
      } finally {
        await browser.close();
      }
    },
  };
}

import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { browseArm } from "./browse";
import { startFakeCodex } from "../fake-codex/server";
import { startProxy } from "../proxy/proxy";
import { SpendMeter } from "../spend-guard";
import { writeChromiumWrapper } from "../chromium";

for (const surface of ["execute", "plain"] as const)
  for (const handoff of ["handoff", "demonstrate"] as const)
    // timeout-justified: a real headless Chromium and extension pairing, then a cancelled handoff.
    test(`Browse ${surface} ends ${handoff} with no user present, including inside execute`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "browse-handoff-"));
      const traceDirectory = join(directory, "trace");
      await mkdir(traceDirectory);
      const site = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () =>
          new Response("<title>Scene</title><p>Scene proof</p>", {
            headers: { "content-type": "text/html" },
          }),
      });
      const credential = { access: "fake-token", accountId: "fake-account" };
      let metrics = "";
      const fake = await startFakeCodex({
        credential,
        policy(request) {
          if (!request.outputs.length)
            return {
              call: {
                name: "tabs",
                arguments: { action: "new", url: `http://127.0.0.1:${site.port}` },
              },
            };
          const tab = Number(/"tab"\s*:\s*(\d+)/.exec(request.outputs[0]!)?.[1]);
          if (request.outputs.length === 1) {
            const expression =
              "JSON.stringify({width:innerWidth,height:innerHeight,language:navigator.language,text:document.body.innerText})";
            return {
              call:
                surface === "execute"
                  ? {
                      name: "execute",
                      arguments: {
                        tab,
                        code: `return await page.evaluate(${JSON.stringify(expression)});`,
                      },
                    }
                  : { name: "eval", arguments: { tab, expression } },
            };
          }
          metrics = request.outputs.at(-1)!;
          return {
            call:
              surface === "execute"
                ? { name: "execute", arguments: { tab, code: `await ${handoff}("Sign in");` } }
                : { name: handoff, arguments: { tab, message: "Sign in" } },
          };
        },
      });
      const proxy = await startProxy({
        upstream: fake.url,
        credential,
        chat: { upstream: fake.chatUrl, key: credential.access },
        model: "glm-5.3-flash",
        meter: new SpendMeter(5),
        ledgerPath: join(directory, "ledger.jsonl"),
      });
      const scope = proxy.open(
        { run: "handoff", arm: `browse-${surface}`, scenario: "scene", repetition: 1 },
        traceDirectory,
      );
      try {
        const wrapper = await writeChromiumWrapper(directory, chromium.executablePath());
        const result = await browseArm(surface).run({
          task: "Use the browser",
          model: "glm-5.3-flash",
          reasoningEffort: "high",
          maxSteps: 5,
          timeoutMs: 20_000,
          endpoint: {
            apiUrl: scope.responsesUrl,
            codexBaseUrl: scope.codexBaseUrl,
            token: scope.token,
          },
          chromium: { executablePath: wrapper.path, headless: true },
          directory,
          traceDirectory,
          signal: new AbortController().signal,
        });
        expect(result).toMatchObject({
          status: "needs_owner",
          final: "No user present; browser handoff cannot continue.",
          steps: 3,
        });
        expect(metrics).toContain("Scene proof");
        const unescaped = metrics.replaceAll('\\"', '"');
        expect(unescaped).toContain('"width":1280');
        expect(unescaped).toContain('"height":720');
        expect(unescaped).toContain('"language":"en-US"');
        const manifest = JSON.parse(await readFile(join(traceDirectory, "manifest.json"), "utf8"));
        expect(manifest.browser).toMatchObject({
          headless: true,
          adBlocking: false,
          humanInput: true,
        });
        expect(scope.close().calls).toBe(3);
      } finally {
        scope.close();
        await proxy.stop();
        await fake.stop();
        await site.stop(true);
        await rm(directory, { recursive: true, force: true });
      }
    }, 30_000);

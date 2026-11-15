import { test } from "node:test";
import assert from "node:assert/strict";
import { runGeminiJourney } from "./gemini";
import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import { z } from "zod";

test("a malformed management call returns a recoverable tool error before a corrected call", async (t) => {
  let turn = 0;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      candidates: [
        {
          content: {
            parts:
              turn++ < 2
                ? [
                    {
                      functionCall: {
                        name: "browser_manage",
                        args:
                          turn === 1
                            ? { operation: "accounts" }
                            : { operation: "accounts", tab: "tab" },
                      },
                    },
                  ]
                : [{ text: "Recovered" }],
          },
        },
      ],
    }),
  );
  const dispatched: { name: string; input: BrowserInput }[] = [];
  const result = await runGeminiJourney({
    key: "fixture",
    prompt: "List accounts",
    browser: {
      async execute(name, input) {
        dispatched.push({ name, input });
        return { status: "succeeded", accounts: [] };
      },
    },
  });
  assert.equal(result.final, "Recovered");
  assert.deepEqual(dispatched, [{ name: "browser_accounts", input: { tab: "tab" } }]);
  assert.equal(result.trace[0]!.result.status, "failed");
  assert.match(result.trace[0]!.result.message!, /Invalid browser tool input/);
  assert.equal(result.trace[1]!.result.status, "succeeded");
});

test("code-omitted baselines are delivered before later unchanged observations suppress content", async (t) => {
  const detail = "Account balance is 42";
  const observation = {
    id: "unseen",
    url: "https://example.com/account",
    title: "Account",
    text: detail,
    elements: [],
  };
  const outputs: BrowserResult[] = [
    {
      status: "succeeded",
      observation,
      code: { output: { ready: true }, calls: [{ name: "browser_observe", status: "succeeded" }] },
    },
    {
      status: "succeeded",
      observation: { ...observation, id: "visible", textUnchangedFrom: "unseen" },
    },
    {
      status: "succeeded",
      observation: { ...observation, id: "unchanged", textUnchangedFrom: "visible" },
    },
  ];
  const delivered: BrowserInput[] = [];
  let turn = 0;
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    const request = z
      .object({
        contents: z.array(
          z.object({
            parts: z.array(
              z
                .object({
                  functionResponse: z.object({ response: z.json() }).optional(),
                })
                .passthrough(),
            ),
          }),
        ),
      })
      .parse(JSON.parse(String(init?.body)));
    const response = request.contents
      .at(-1)!
      .parts.find((part) => part.functionResponse)?.functionResponse;
    if (response) delivered.push(response.response);
    const current = turn++;
    return Response.json({
      candidates: [
        {
          content: {
            parts:
              current < 3
                ? [
                    {
                      functionCall: {
                        name: current === 0 ? "browser_run" : "browser_observe",
                        args:
                          current === 0
                            ? { tab: "tab", code: "return {ready:true};" }
                            : { tab: "tab" },
                      },
                    },
                  ]
                : [{ text: "Balance is 42" }],
          },
        },
      ],
    });
  });
  let execution = 0;
  const saved: BrowserResult[] = [];
  const result = await runGeminiJourney({
    key: "fixture",
    prompt: "Check balance",
    browser: {
      async execute() {
        return outputs[execution++]!;
      },
    },
    onStep: async (step) => {
      saved.push(step.result);
    },
  });
  assert.equal(result.final, "Balance is 42");
  assert.equal(delivered.length, 3);
  assert.equal(JSON.stringify(delivered[0]).includes(detail), false);
  assert.equal(JSON.stringify(delivered[1]).includes(detail), true);
  assert.equal(JSON.stringify(delivered[2]).includes(detail), false);
  assert.deepEqual(saved, outputs);
  assert.equal(saved[1]!.observation!.text, detail);
});
test("provider failure preserves completed steps and keeps total usage and cost unknown", async (t) => {
  let calls = 0;
  const key = "fixture-key-not-a-secret";
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return calls === 1
      ? Response.json({
          modelVersion: "fixture-model",
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "browser_manage", args: { operation: "tabs" } } }],
              },
            },
          ],
        })
      : Response.json({ error: { status: "RESOURCE_EXHAUSTED", message: key } }, { status: 429 });
  });
  const saved: string[] = [];
  const result = await runGeminiJourney({
    key,
    prompt: "Observe",
    browser: {
      async execute() {
        return { status: "succeeded", tabs: [] };
      },
    },
    onStep: async (step) => {
      saved.push(step.tool);
    },
  });
  assert.equal(result.failure, "provider-failure");
  assert.equal(result.modelVersion, "fixture-model");
  assert.equal(result.trace.length, 1);
  assert.deepEqual(saved, ["browser_tabs"]);
  assert.equal(result.usage, null);
  assert.equal(result.cost, null);
  assert.doesNotMatch(result.error!, new RegExp(key));
});

for (const batching of ["guarded", "single"] as const) {
  test(`${batching} batches fence subsequent calls at their configured boundary`, async (t) => {
    let turn = 0;
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        candidates: [
          {
            content: {
              parts:
                ++turn === 1
                  ? [1, 2].map(() => ({
                      functionCall:
                        batching === "single"
                          ? { name: "browser_tabs", args: {} }
                          : { name: "browser_manage", args: { operation: "tabs" } },
                    }))
                  : [{ text: "Done" }],
            },
          },
        ],
      }),
    );
    let executed = 0;
    const result = await runGeminiJourney({
      key: "fixture",
      prompt: "Read tabs",
      batching,
      browser: {
        async execute() {
          executed++;
          return { status: "succeeded", tabs: [] };
        },
      },
    });
    assert.equal(executed, batching === "single" ? 1 : 2);
    assert.equal(result.trace[1]!.result.status, batching === "single" ? "failed" : "succeeded");
  });
}

for (const includeObservation of [false, true]) {
  test(`code response presentation preserves raw trace and honors includeObservation=${includeObservation}`, async (t) => {
    const detail = "Detailed field content retained only when requested";
    const raw: BrowserResult = {
      status: "succeeded",
      observation: {
        id: "o1",
        url: "https://example.com/form",
        title: "Form",
        text: detail,
        elements: [{ ref: "e1", role: "textbox", name: "Name" }],
      },
      code: {
        output: { names: ["Ada"] },
        calls: [{ name: "browser_observe", status: "succeeded" }],
      },
      timing: {
        startedAt: 1,
        durationMilliseconds: 2,
        driver: { name: "patchright", version: "fixture" },
        browserVersions: ["fixture"],
        observationBytes: null,
        observationTokens: null,
        spans: [],
      },
    };
    let turn = 0;
    let shown: BrowserInput | undefined;
    t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (++turn === 1)
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: "browser_run",
                      args: { tab: "tab", code: "return {names:['Ada']};", includeObservation },
                    },
                  },
                ],
              },
            },
          ],
        });
      const request = z
        .object({
          contents: z.array(
            z.object({
              parts: z.array(
                z
                  .object({ functionResponse: z.object({ response: z.json() }).optional() })
                  .passthrough(),
              ),
            }),
          ),
        })
        .parse(JSON.parse(String(init?.body)));
      shown = request.contents.at(-1)!.parts.find((part) => part.functionResponse)!
        .functionResponse!.response;
      return Response.json({ candidates: [{ content: { parts: [{ text: "Done" }] } }] });
    });
    const saved: BrowserResult[] = [];
    const result = await runGeminiJourney({
      key: "fixture",
      prompt: "Extract names",
      browser: {
        async execute() {
          return raw;
        },
      },
      onStep: async (step) => {
        saved.push(step.result);
      },
    });
    assert.equal(saved[0], raw);
    assert.equal(result.trace[0]!.result, raw);
    assert.equal(raw.observation!.text, detail);
    assert.ok(shown);
    const modelResponse = JSON.stringify(shown);
    assert.equal(modelResponse.includes(detail), includeObservation);
    assert.equal(modelResponse.includes('"timing"'), false);
    assert.ok(modelResponse.includes('"names":["Ada"]'));
    assert.ok(modelResponse.includes('"id":"o1"'));
  });
}

test("guarded batches stop at an observed dialog before any later input", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      candidates: [
        {
          content: {
            parts: [1, 2].map(() => ({
              functionCall: { name: "browser_observe", args: { tab: "tab" } },
            })),
          },
        },
      ],
    }),
  );
  let executed = 0;
  const result = await runGeminiJourney({
    key: "fixture",
    prompt: "Read",
    maxTurns: 1,
    browser: {
      async execute() {
        executed++;
        return {
          status: "succeeded",
          observation: {
            id: "observation",
            url: "https://example.com",
            title: "Dialog",
            text: "",
            elements: [],
            dialog: { id: "dialog", type: "alert", message: "Review", defaultValue: "" },
          },
        };
      },
    },
  });
  assert.equal(executed, 1);
  assert.equal(result.trace[1]!.result.status, "failed");
});

for (const batching of ["guarded", "single"] as const) {
  for (const capability of ["browser_manage", "browser_run"] as const) {
    test(`${batching} mode admits only its configured ${capability} capability`, async (t) => {
      let declared = false;
      t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body));
        declared = request.tools[0].functionDeclarations.some(
          (tool: { name: string }) => tool.name === capability,
        );
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: capability,
                      args:
                        capability === "browser_manage"
                          ? { operation: "tabs" }
                          : { tab: "tab", code: "return await browser.observe();" },
                    },
                  },
                ],
              },
            },
          ],
        });
      });
      const executed: string[] = [];
      const result = await runGeminiJourney({
        key: "fixture",
        prompt: "Fill name",
        batching,
        maxTurns: 1,
        browser: {
          async execute(name) {
            executed.push(name);
            return { status: "succeeded" };
          },
        },
      });
      assert.equal(declared, batching === "guarded");
      assert.deepEqual(
        executed,
        batching === "guarded"
          ? [capability === "browser_manage" ? "browser_tabs" : capability]
          : [],
      );
      assert.equal(result.trace[0]!.result.status, batching === "guarded" ? "succeeded" : "failed");
    });
  }
}

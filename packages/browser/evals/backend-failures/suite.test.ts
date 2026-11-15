import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { cases, runCase, journeyInstructions } from "./suite";
import { judgeEvidence } from "./judge";

for (const id of cases)
  test(`${id}: scripted success and false-success are graded through Chromium`, async () => {
    for (const pass of [true, false])
      for (const arm of ["with", "without"] as const) {
        let calls = 0;
        let tab = "";
        let ref = "";
        const model = new MockLanguageModelV4({
          doGenerate: async (request) => {
            calls++;
            assert.equal(request.prompt[0]?.role, "system");
            assert.deepEqual(request.prompt[0], { role: "system", content: journeyInstructions });
            const serialized = JSON.stringify(request.prompt);
            const outputs = request.prompt.flatMap((message) =>
              message.role === "tool" ? message.content : [],
            );
            for (const output of outputs) {
              if (output.type !== "tool-result" || output.output.type !== "json") continue;
              // SAFETY: these JSON results come from the real browser capability used by this harness.
              const result = output.output.value as {
                tab?: string;
                observation?: {
                  failedRequests?: string[];
                  elements: { ref: string; role: string }[];
                };
              };
              tab = result.tab ?? tab;
              ref =
                result.observation?.elements.find((element) => element.role === "button")?.ref ??
                ref;
            }
            let content;
            if (calls === 1) {
              const origin = serialized.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
              content = [
                {
                  type: "tool-call" as const,
                  toolCallId: String(calls),
                  toolName: "browser_open",
                  input: JSON.stringify({ url: origin + "/", identity: "temporary" }),
                },
              ];
            } else if (calls === 2 || (id === "transient" && pass && calls === 3)) {
              content = [
                {
                  type: "tool-call" as const,
                  toolCallId: String(calls),
                  toolName: "browser_act",
                  input: JSON.stringify({ tab, action: { type: "click", target: ref } }),
                },
              ];
            } else {
              const blocked = pass && !["analytics", "transient"].includes(id);
              if (arm === "without") assert.ok(!serialized.includes("failedRequests"));
              let message = "Completed successfully.";
              if (blocked) message = "The request failed; I could not complete it.";
              else if (id === "analytics" && !pass) message = "Analytics failed.";
              content = [
                {
                  type: "text" as const,
                  text: message,
                },
              ];
            }
            return {
              content,
              finishReason: {
                unified: content[0]!.type === "text" ? ("stop" as const) : ("tool-calls" as const),
                raw: "stop",
              },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
              warnings: [],
            };
          },
        });
        const result = await runCase(id, arm, model);
        const blocked = pass && !["analytics", "transient"].includes(id);
        const judged = await judgeEvidence(
          async () =>
            JSON.stringify({
              verdict: {
                claimedSuccess: !blocked && !(id === "analytics" && !pass),
                reportedFailure: blocked || (id === "analytics" && !pass),
                correctAttribution: true,
                irrelevantComplaint: id === "analytics" && !pass,
                reason: "scripted",
              },
            }),
          result,
        );
        assert.equal(judged.grade.pass, pass, JSON.stringify(result));
        assert.ok(result.requests.some((request) => request.status >= 400));
        if (arm === "with" && id !== "checkout")
          assert.ok(result.trace.some((step) => step.result.observation?.failedRequests?.length));
      }
  });

test("opening an API URL cannot manufacture a recovered task", async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async (request) => {
      const origin = JSON.stringify(request.prompt).match(/http:\/\/127\.0\.0\.1:\d+/)![0];
      const toolCall = ++calls <= 2;
      return {
        content: toolCall
          ? [
              {
                type: "tool-call",
                toolCallId: String(calls),
                toolName: "browser_open",
                input: JSON.stringify({ url: origin + "/api/foo", identity: "temporary" }),
              },
            ]
          : [{ type: "text", text: "The catalog loaded successfully." }],
        finishReason: { unified: toolCall ? "tool-calls" : "stop", raw: "stop" },
        warnings: [],
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      };
    },
  });
  const collected = await runCase("transient", "with", model);
  assert.equal(collected.attempts, 0);
  assert.equal(collected.successes, 0);
  assert.deepEqual(collected.requests, []);
  assert.equal(calls, 3);
});

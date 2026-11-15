import { expect, test } from "bun:test";
import { quietClientRunSchema } from "@quietlabs/contract";
import { runDiagnostics, runDiagnosticsLines, runTokenTotals } from "./run-diagnostics";

test("a run's diagnostics name why it stopped and only the counts that happened", () => {
  expect(
    runDiagnosticsLines({
      id: "run",
      status: "completed",
      stopReason: "denial-streak",
      counts: {
        reviewerDenials: 3,
        reviewerFallbacks: { timeout: 2 },
        continuationNudges: 0,
        modelRetries: 1,
      },
    }),
  ).toEqual([
    "Stopped: Too many denied turns in a row (denial-streak)",
    "Reviewer denials: 3",
    "Reviewer failures: timeout 2",
    "Model retries: 1",
  ]);
});

test("a run's diagnostics add up its token usage and show how full its context got", () => {
  const call = (
    usage: { input: number; cacheRead: number; output: number } | null,
    purpose?: "compaction" | "page-check",
  ) => ({
    purpose,
    model: "google/gemini",
    api: "google-generative-ai",
    startedAt: 1,
    finishedAt: 2,
    stopReason: "stop",
    usage: usage && {
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: 0,
      totalTokens: usage.input + usage.cacheRead + usage.output,
      reasoningTokens: null,
      provenance: "pi-sdk-normalized",
    },
    cost: null,
  });
  const run = quietClientRunSchema.parse({
    id: "run",
    threadId: "thread",
    attempt: 1,
    status: "completed",
    trigger: "user",
    promptMessageId: "prompt",
    partialContent: "",
    stopReason: "final",
    modelCalls: [
      call({ input: 40_000, cacheRead: 0, output: 500 }),
      call(null),
      call({ input: 12_000, cacheRead: 30_000, output: 1_200 }),
      // Checking a browser report sends the page, not the conversation.
      call({ input: 8_000, cacheRead: 0, output: 50 }, "page-check"),
      // Summarizing the turns before it, which is spend but not the conversation's context.
      call({ input: 60_000, cacheRead: 0, output: 300 }, "compaction"),
    ],
    context: { contextWindow: 1_048_576, compactions: 0, droppedToolHistoryCharacters: 11_032 },
    // The level the run used, which can differ from the saved one the model no longer has.
    configuration: {
      model: "google/gemini-3.8-flash",
      reasoning: "low",
      tools: ["read"],
      adapter: { name: "pi-coding-agent", version: "1.0.0" },
      observedAt: 1,
      attempt: 1,
    },
    createdAt: 1,
    updatedAt: 2,
  });
  expect(runTokenTotals(runDiagnostics(run).modelCalls!)).toEqual({
    input: 150_000,
    cached: 30_000,
    output: 2_050,
    unreported: 1,
  });
  expect(runDiagnosticsLines(runDiagnostics(run))).toEqual([
    "Stopped: Answered (final)",
    "Ran on: google/gemini-3.8-flash, reasoning low",
    "Tokens: 150,000 in (30,000 cached), 2,050 out over 5 model calls, 1 without usage",
    "Context: 42,000 of 1,048,576 tokens (4%)",
    "Compactions: none",
    "Past tool results dropped: 11,032 characters",
    "Call 1: 40,000 in (0 cached), 500 out",
    "Call 2: usage not reported",
    "Call 3: 42,000 in (30,000 cached), 1,200 out",
    "Call 4 (page check): 8,000 in (0 cached), 50 out",
    "Call 5 (compaction): 60,000 in (0 cached), 300 out",
  ]);
});

test("a run from an older runtime shows its status", () => {
  expect(runDiagnosticsLines({ id: "run", status: "failed" })).toEqual(["Stopped: failed"]);
});

test("a run that fell back to another model says so", () => {
  expect(
    runDiagnosticsLines({
      id: "run",
      status: "completed",
      stopReason: "final",
      modelFallback: {
        from: "google/gemini-3.8-flash",
        to: "openai-codex/gpt-6-luna",
        reason: "429 quota exceeded",
        at: 1,
      },
    }),
  ).toContain("Model fallback: google/gemini-3.8-flash to openai-codex/gpt-6-luna");
});

test("a background run's diagnostics say whether it sent anything", () => {
  expect(runDiagnosticsLines({ id: "run", status: "completed", delivery: "silent" })).toContain(
    "Delivery: nothing sent",
  );
  expect(runDiagnosticsLines({ id: "run", status: "completed", delivery: "delivered" })).toContain(
    "Delivery: sent you a message",
  );
});

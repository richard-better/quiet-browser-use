import { describe, expect, test } from "bun:test";
import {
  approvalResponseOutcomeSchema,
  quietBackgroundTaskInputSchema,
  quietInstallationBootstrapRequestSchema,
  quietInstallationBootstrapResponseSchema,
  quietCommandSchema,
  quietThreadSchema,
  quietSkillSchema,
  quietAgentPaymentsSettingsSchema,
  quietAgentPaymentsAvailabilitySchema,
} from "./public";
import { quietSnapshotSchema } from "./snapshot";
import { quietModelCallSchema } from "../conversation/runs";
import { QUIET_AGENT_PAYMENTS_DEFAULT_PROVIDER } from "./payments";

/** A minimal snapshot whose one approval carries a future status this fixture does not know. */
function snapshotWithFutureApprovalStatus() {
  return {
    cursor: 3,
    sessions: [],
    messages: [],
    runs: [],
    approvals: [
      {
        id: "approval-1",
        runId: "run-1",
        toolCallId: "call-1",
        title: "Send an email",
        detail: "detail",
        status: "superseded",
        createdAt: 1,
      },
    ],
    attachments: [],
    schedules: [],
    capabilities: [],
  };
}

describe("Runtime contract", () => {
  test("legacy registry skills remain search-only after migrating to bundled skills", () => {
    const skill = {
      name: "office-documents",
      instructions: "Create the requested document.",
      enabled: true,
      source: "registry",
    };
    expect(quietSkillSchema.parse(skill)).toMatchObject({
      source: "shared",
      enabled: true,
      autoEnable: false,
    });
    expect(quietSkillSchema.parse({ ...skill, autoEnable: true }).autoEnable).toBe(true);
    expect(quietSkillSchema.parse({ ...skill, source: "shared" }).autoEnable).toBeUndefined();
    expect(() => quietSkillSchema.parse({ ...skill, autoEnable: "false" })).toThrow();
  });
  test("agent payments default off and settings never contain credentials", () => {
    expect(quietAgentPaymentsSettingsSchema.parse({})).toEqual({
      enabled: false,
      provider: QUIET_AGENT_PAYMENTS_DEFAULT_PROVIDER,
    });
    expect(() =>
      quietAgentPaymentsSettingsSchema.parse({ enabled: true, accessToken: "secret" }),
    ).toThrow();
    expect(
      quietAgentPaymentsAvailabilitySchema.parse({
        enabled: false,
        provider: QUIET_AGENT_PAYMENTS_DEFAULT_PROVIDER,
        configured: false,
        available: false,
        reason: "Payments are disabled by the owner.",
      }).available,
    ).toBe(false);
  });
  test("model usage requires consistent disjoint counts and preserves missing usage", () => {
    const call = {
      model: "fixture/model",
      api: "fixture",
      startedAt: 1,
      finishedAt: 2,
      stopReason: "stop",
      cost: null,
      usage: {
        inputTokens: 8,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        totalTokens: 14,
        reasoningTokens: 1,
        provenance: "pi-sdk-normalized",
      },
    };
    expect(quietModelCallSchema.parse(call).usage?.totalTokens).toBe(14);
    expect(quietModelCallSchema.parse({ ...call, usage: null }).usage).toBeNull();
    expect(() =>
      quietModelCallSchema.parse({ ...call, usage: { ...call.usage, totalTokens: 17 } }),
    ).toThrow();
    expect(() =>
      quietModelCallSchema.parse({ ...call, usage: { ...call.usage, reasoningTokens: 3 } }),
    ).toThrow();
  });
  test("a future approval status remains a strict runtime error", () => {
    expect(() => quietSnapshotSchema.parse(snapshotWithFutureApprovalStatus())).toThrow();
  });

  test("keeps the installation bootstrap capability narrow and operation-matched", () => {
    const request = quietInstallationBootstrapRequestSchema.parse({
      inference: { modelId: "model", providerId: "provider", reasoningEffort: "medium" },
      operation: "create",
      repositoryPath: "/workspace/assistant",
      source: "quiet-onboarding:test",
    });
    expect(request.operation).toBe("create");
    expect(
      quietInstallationBootstrapRequestSchema.safeParse({
        ...request,
        runtimeToken: "must-not-cross-the-bootstrap-boundary",
      }).success,
    ).toBeFalse();
    expect(
      quietInstallationBootstrapResponseSchema.parse({ operation: "submit", accepted: true }),
    ).toEqual({ operation: "submit", accepted: true });
  });

  test("round-trips a reader session's role and rejects an unknown role", () => {
    const base = {
      id: "background:reader",
      title: "Reading the inbox",
      workspace: "/workspace",
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      pinned: false,
    };
    expect(quietThreadSchema.parse({ ...base, role: "reader" }).role).toBe("reader");
    expect(quietThreadSchema.parse(base).role).toBeUndefined();
    expect(() => quietThreadSchema.parse({ ...base, role: "owner" })).toThrow();
  });

  test("a background task input accepts an optional reader role and rejects other roles", () => {
    expect(
      quietBackgroundTaskInputSchema.parse({
        title: "Read the inbox",
        instruction: "Summarize unread mail and propose replies.",
        role: "reader",
      }),
    ).toMatchObject({ role: "reader" });
    expect(
      quietBackgroundTaskInputSchema.parse({ title: "Plan a trip", instruction: "Find flights." })
        .role,
    ).toBeUndefined();
    expect(() =>
      quietBackgroundTaskInputSchema.parse({ title: "x", instruction: "y", role: "owner" }),
    ).toThrow();
  });
});

describe("thread.prompt time zone (#103)", () => {
  const prompt = {
    type: "thread.prompt",
    idempotencyKey: "prompt",
    threadId: "session",
    messageId: "message",
    runId: "run",
    content: "Remind me at 7",
  };

  test("carries the sending app's zone and kind", () => {
    expect(
      quietCommandSchema.parse({ ...prompt, timeZone: "Europe/Budapest", client: "ios" }),
    ).toMatchObject({ timeZone: "Europe/Budapest", client: "ios" });
  });

  test("drops an unknown zone or client instead of rejecting the message", () => {
    const parsed = quietCommandSchema.parse({
      ...prompt,
      timeZone: "Mars/Olympus_Mons",
      client: "watch",
    });
    expect(parsed).toMatchObject({ type: "thread.prompt", content: "Remind me at 7" });
    expect(parsed).not.toHaveProperty("timeZone", "Mars/Olympus_Mons");
    expect(parsed).not.toHaveProperty("client", "watch");
  });
});

test("approval outcome admits additive fields while an absent or unknown resolution stays ambiguous", () => {
  const outcome = { approvalId: "approval-1", status: "approved", resolvedNow: true };
  expect(approvalResponseOutcomeSchema.parse({ ...outcome, future: "additive" })).toEqual(outcome);
  expect(approvalResponseOutcomeSchema.safeParse({ approvalId: "approval-1" }).success).toBe(false);
  expect(
    approvalResponseOutcomeSchema.safeParse({ ...outcome, status: "future-status" }).success,
  ).toBe(false);
});

describe("thread.forward (refused sends)", () => {
  test("the owner's tap names the home thread and the refused entry", () => {
    expect(
      quietCommandSchema.parse({
        type: "thread.forward",
        idempotencyKey: "forward-1",
        threadId: "thread-home",
        entryId: 12,
      }),
    ).toMatchObject({ type: "thread.forward", threadId: "thread-home", entryId: 12 });
    expect(() =>
      quietCommandSchema.parse({
        type: "thread.forward",
        idempotencyKey: "forward-2",
        threadId: "thread-home",
        entryId: 0,
      }),
    ).toThrow();
  });
});

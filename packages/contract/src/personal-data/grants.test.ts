import { describe, expect, test } from "bun:test";
import {
  egressGrantRequestSchema,
  grantAppliesToThread,
  grantInputSchema,
  grantOperationIdSchema,
  grantOperationResultSchema,
  grantOperationConflictSchema,
  grantSchema,
  intentGrantRequestSchema,
  recipientGrantRequestSchema,
} from "./grants";

describe("owner grants", () => {
  test("operation ids have one canonical UUID spelling at the untyped wire boundary", () => {
    const id = "00000000-0000-4000-8000-00000000aaaa";
    expect(grantOperationIdSchema.parse(id)).toBe(id);
    for (const invalid of [id.toUpperCase(), ` ${id}`, id.replaceAll("-", ""), "not-a-uuid", ""])
      expect(grantOperationIdSchema.safeParse(invalid).success).toBe(false);
  });

  test("replayed grants remain parseable and operation metadata stays outside strict grant shapes", () => {
    const id = "00000000-0000-4000-8000-00000000aaaa";
    const input = {
      kind: "recipient",
      recipients: ["anna@example.com"],
      scope: { kind: "thread" },
      reason: "reply",
      threadId: "thread-1",
    };
    const grant = grantSchema.parse({
      ...input,
      id: "grant-1",
      runId: null,
      approvalId: null,
      createdAt: 1,
      expiresAt: 2,
      lastUsedAt: null,
    });
    expect(
      grantOperationResultSchema.parse({ operation: { id, outcome: "replayed" }, grant }),
    ).toEqual({ operation: { id, outcome: "replayed" }, grant });
    expect(grantOperationConflictSchema.parse({ error: "grant_operation_conflict" })).toEqual({
      error: "grant_operation_conflict",
    });
    expect(grantInputSchema.safeParse({ ...input, operationId: id }).success).toBe(false);
    expect(grantSchema.safeParse({ ...grant, operationId: id }).success).toBe(false);
    expect(
      grantOperationResultSchema.safeParse({
        operation: { id, outcome: "created" },
        grant: { ...grant, operationId: id },
      }).success,
    ).toBe(false);
  });

  test("an egress grant request names its hosts, mode, scope and reason, defaulting its kind", () => {
    const request = egressGrantRequestSchema.parse({
      hosts: ["Photos.Example.com"],
      mode: "fetch",
      scope: { kind: "duration", minutes: 60 },
      reason: "download the album",
    });
    expect(request).toMatchObject({ kind: "egress", hosts: ["photos.example.com"] });
    expect(() =>
      egressGrantRequestSchema.parse({
        hosts: ["*"],
        mode: "fetch",
        scope: { kind: "thread" },
        reason: "everything",
      }),
    ).toThrow();
    expect(
      grantInputSchema.parse({
        hosts: ["files.example.com"],
        mode: "full",
        scope: { kind: "thread" },
        reason: "upload",
        threadId: "thread-1",
      }).kind,
    ).toBe("egress");
  });

  test("a recipient grant lower-cases its recipients and needs at least one", () => {
    const request = recipientGrantRequestSchema.parse({
      kind: "recipient",
      recipients: [" Anna@Example.com "],
      scope: { kind: "thread" },
      reason: "reply to Anna",
    });
    expect(request.recipients).toEqual(["anna@example.com"]);
    expect(() =>
      recipientGrantRequestSchema.parse({
        kind: "recipient",
        recipients: [],
        scope: { kind: "thread" },
        reason: "nobody",
      }),
    ).toThrow();
  });

  test("an intent grant is thread-scoped and names its effects and targets", () => {
    const request = intentGrantRequestSchema.parse({
      kind: "intent",
      intent: "Reply to Anna about the invoice",
      effects: ["communicate"],
      recipients: ["anna@example.com"],
      hosts: ["gmail"],
      scope: { kind: "thread" },
      reason: "Reply to Anna about the invoice",
    });
    expect(request.effects).toEqual(["communicate"]);
    expect(() =>
      intentGrantRequestSchema.parse({ ...request, scope: { kind: "duration", minutes: 5 } }),
    ).toThrow();
    expect(() => intentGrantRequestSchema.parse({ ...request, effects: [] })).toThrow();
  });

  test("thread grants apply only to their thread; duration grants to any", () => {
    const base = {
      id: "grant-1",
      reason: "reply",
      threadId: "thread-1",
      runId: null,
      approvalId: null,
      createdAt: 1,
      expiresAt: 2,
      lastUsedAt: null,
    };
    const thread = grantSchema.parse({
      ...base,
      kind: "recipient",
      recipients: ["anna@example.com"],
      scope: { kind: "thread" },
    });
    const durable = grantSchema.parse({
      ...base,
      kind: "recipient",
      recipients: ["anna@example.com"],
      scope: { kind: "duration", minutes: 60 },
    });
    expect(grantAppliesToThread(thread, "thread-1")).toBe(true);
    expect(grantAppliesToThread(thread, "thread-2")).toBe(false);
    expect(grantAppliesToThread(durable, "thread-2")).toBe(true);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type {
  BrowserAccountScope,
  BrowserAction,
  BrowserIdentity,
  BrowserArtifact,
  BrowserObservation,
  BrowserResult,
} from "@quietlabs/browser-contract";
import {
  procedureStepSchema,
  type ProcedureResult,
  type ProcedureStep,
} from "@quietlabs/browser-contract";

const recordSchema = z
  .object({
    version: z.literal(1),
    identity: z.enum(["owner", "agent", "temporary"]),
    origin: z.url(),
    account: z.string().min(1),
    name: z.string().min(1).max(100),
    steps: z.array(procedureStepSchema).min(1).max(30),
    expiresAt: z.number(),
    provenance: z.object({
      taskId: z.string(),
      artifactId: z.string().uuid(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      recordedAt: z.number(),
    }),
  })
  .strict();
type ProcedureScope = BrowserAccountScope & { identity: BrowserIdentity };
type VerifiedScope = ProcedureScope & { account: string };

/** Stores successful grounded navigation hints; authority and live controls are never cached. */
export class SiteProcedures {
  private readonly tabs = new Map<
    string,
    {
      elements: BrowserObservation["elements"];
      steps: ProcedureStep[];
      uncertain: boolean;
      completions: Map<string, ProcedureStep[]>;
    }
  >();
  constructor(
    private readonly directory: string,
    private readonly now: () => number = Date.now,
  ) {}

  observe(tab: string, observation: BrowserObservation) {
    const trace = this.tabs.get(tab) ?? {
      elements: [],
      steps: [],
      uncertain: false,
      completions: new Map(),
    };
    trace.elements = observation.elements;
    this.tabs.set(tab, trace);
  }

  prepare(tab: string, action: BrowserAction, existing: BrowserArtifact[]) {
    const previous = new Set(existing.map((artifact) => artifact.id));
    const trace = this.tabs.get(tab);
    const target =
      "target" in action
        ? trace?.elements.find((element) => element.ref === action.target)
        : undefined;
    const step = target
      ? procedureStepSchema.safeParse({ role: target.role, name: target.name, action: action.type })
      : undefined;
    return (result: BrowserResult) => {
      const { status } = result;
      if (!trace) return;
      if (status === "uncertain") trace.uncertain = true;
      if (status !== "succeeded") return;
      if (action.type === "navigate") {
        trace.steps = [];
        trace.uncertain = false;
      }
      if (step?.success && !step.data.name.includes("[redacted]")) trace.steps.push(step.data);
      if (trace.steps.length > 30) trace.steps.shift();
      if (!trace.uncertain)
        for (const artifact of result.artifacts ?? []) {
          if (
            !previous.has(artifact.id) &&
            artifact.provenance?.tab === tab &&
            !trace.completions.has(artifact.id)
          )
            trace.completions.set(
              artifact.id,
              trace.steps.map((step) => ({ ...step })),
            );
        }
    };
  }

  forget(tab: string) {
    this.tabs.delete(tab);
  }

  private scope(scope: ProcedureScope | undefined, account: string | null): VerifiedScope {
    if (
      !scope?.account ||
      account !== scope.account ||
      new URL(scope.origin).origin !== scope.origin
    )
      throw new Error("Verify the selected site account before using procedures.");
    return { identity: scope.identity, origin: scope.origin, account: scope.account };
  }
  private path(scope: VerifiedScope, name: string) {
    return join(
      this.directory,
      createHash("sha256")
        .update(JSON.stringify([scope.identity, scope.origin, scope.account, name]))
        .digest("hex") + ".json",
    );
  }

  async record(
    taskId: string,
    tab: string,
    scope: ProcedureScope | undefined,
    account: string | null,
    name: string,
    artifact: BrowserArtifact,
  ): Promise<ProcedureResult> {
    const verified = this.scope(scope, account);
    const trace = this.tabs.get(tab);
    const proof = artifact.provenance;
    const steps = trace?.completions.get(artifact.id);
    if (
      !steps?.length ||
      proof?.tab !== tab ||
      proof.origin !== verified.origin ||
      proof.account !== verified.account
    )
      throw new Error("A successful trace and verified account file are required before learning.");
    const recordedAt = this.now();
    const record = recordSchema.parse({
      version: 1,
      ...verified,
      name,
      steps,
      expiresAt: recordedAt + 7 * 24 * 60 * 60_000,
      provenance: { taskId, artifactId: artifact.id, sha256: proof.sha256, recordedAt },
    });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path(verified, name));
    } finally {
      await rm(temporary, { force: true });
    }
    return {
      state: "recorded",
      name,
      message:
        "Recorded successful navigation hints. Recheck the account, current controls and file contents on every reuse.",
      steps: record.steps,
      expiresAt: record.expiresAt,
      provenance: record.provenance,
    };
  }

  async lookup(
    tab: string,
    scope: ProcedureScope | undefined,
    account: string | null,
    name: string,
  ): Promise<ProcedureResult> {
    const verified = this.scope(scope, account);
    let record: z.infer<typeof recordSchema>;
    try {
      record = recordSchema.parse(JSON.parse(await readFile(this.path(verified, name), "utf8")));
    } catch {
      return {
        state: "unavailable",
        name,
        steps: [],
        message:
          "No verified procedure is available for this site and account. Observe the page and perform the task normally.",
      };
    }
    if (
      record.identity !== verified.identity ||
      record.origin !== verified.origin ||
      record.account !== verified.account ||
      record.name !== name
    )
      return {
        state: "unavailable",
        name,
        steps: [],
        message: "Procedure scope does not match this task.",
      };
    const first = record.steps[0]!;
    const grounded = this.tabs
      .get(tab)
      ?.elements.some((element) => element.role === first.role && element.name === first.name);
    if (record.expiresAt <= this.now() || !grounded)
      return {
        state: "revalidate",
        name,
        steps: [],
        message:
          "This procedure expired or the page changed. Find current controls and verify the resulting file before recording it again.",
        expiresAt: record.expiresAt,
        provenance: record.provenance,
      };
    return {
      state: "ready",
      name,
      steps: record.steps,
      message:
        "These are navigation hints, not authorization or executable references. Match each step to the current observation and verify the exact requested file and account.",
      expiresAt: record.expiresAt,
      provenance: record.provenance,
    };
  }
}

import { z } from "zod";
import {
  OwnerInputNotDispatchedError,
  liveFrameSchema,
  ownerSnapshotSchema,
  type LiveFramePreview,
  type OwnerInput,
} from "./owner";
import { browserRunAdmittedSchema, type BrowserIdentity } from "./identity";
import type { BrowserPaymentCredential } from "./payment";
import type { BrowserVariables } from "./variables";
import { browserResultSchema, type BrowserResult } from "./result";
import type { BrowserInput, BrowserToolName } from "./tools";

type LiveFrameRequest = { tab: string; after?: string; preview?: LiveFramePreview };

/** The body that admits a run; `timeZone` is present only when the owner's zone is known. */
type RunAdmission = { sessionId: string; runId: string; timeZone?: string };

/** What the runtime tells the browser service about a run when it is admitted. */
export type BrowserRunOptions = {
  admissionAttempt?: () => { confirmedSettled(): void };
  /**
   * The owner's IANA time zone, read when the run is admitted: the run's pages show times in it.
   * Undefined when the owner's zone is unknown, so pages keep the browser host's own zone. A run
   * keeps the zone it was admitted with; a later run takes the zone current then.
   */
  timeZone?: () => string | undefined;
  /** Observe an exact admitted backend run's tool request independently of caller cancellation. */
  toolAttempt?: (incarnationId: string) => { attemptId?: string; confirmedSettled(): void };
};

class BrowserRequestError extends Error {
  /** `reason` is the host's own explanation of a refused operation, when it gave one. */
  constructor(
    readonly status: number,
    reason?: string,
  ) {
    super(
      reason ??
        (status === 404 ? "Browser run is unavailable." : `Browser request failed (${status}).`),
    );
  }
}

export class BrowserRunUnavailableError extends BrowserRequestError {
  constructor() {
    super(404);
  }
}

/** Why a browser request failed, in a few words the agent and the runtime log can both use. */
function interruptionCause(error: Error | undefined) {
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "the browser did not answer within 45 seconds";
  if (error instanceof BrowserRequestError) return error.message;
  return "the browser could not be reached";
}

function interruptedTask(): BrowserResult {
  return {
    status: "uncertain",
    message:
      "Browser task was interrupted and its tab handles are unavailable. Open a new tab to inspect the site and verify earlier action effects before repeating them.",
  };
}

/** Loopback, or a single-label Compose service name on the internal network. */
function internalHost(hostname: string) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname) || /^[a-z0-9-]+$/u.test(hostname);
}

/** Only the trusted runtime constructs this client; credentials never enter model arguments. */
export class BrowserServiceClient {
  private readonly requests = new AbortController();
  private readonly cleanup = new AbortController();
  private stopping = false;

  /** Cancel ordinary requests immediately; all disposal shares one short shutdown budget. */
  beginShutdown() {
    if (this.stopping) return;
    this.stopping = true;
    this.requests.abort(new Error("Runtime is stopping."));
    const deadline = setTimeout(
      () => this.cleanup.abort(new Error("Browser shutdown deadline.")),
      500,
    );
    deadline.unref?.();
  }

  /** Containing browser host: attached Chrome and handed tabs cannot prove independence. */
  get resourceIdentity() {
    const origin = new URL(this.origin);
    if (["localhost", "[::1]"].includes(origin.hostname)) origin.hostname = "127.0.0.1";
    return `browser-host:${origin.origin}`;
  }
  constructor(
    private readonly origin: string,
    private readonly token: string,
    /** How requests reach the host; a Unix socket fetch when it serves on one. */
    private readonly fetcher: typeof fetch = fetch,
    private readonly options: {
      /**
       * The W3C `traceparent` of the caller's current span, sent with each request so the
       * service's spans join the caller's trace. Absent, requests carry none.
       */
      traceparent?: () => string | undefined;
    } = {},
  ) {
    const parsed = new URL(origin);
    if (
      parsed.protocol !== "http:" ||
      !internalHost(parsed.hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== "/"
    )
      throw new Error("Browser service must use a loopback or internal service origin.");
    if (token.length < 32) throw new Error("Browser host token is invalid.");
  }

  capability(sessionId: string, runId: string, options: BrowserRunOptions = {}) {
    const handoffSettlements = new Map<
      string,
      { run: string; attemptId?: string; confirm(): void }[]
    >();
    const pendingReads = new Set<Promise<void>>();
    const failedSettlements = new Map<string, { run: string; confirm(): void }[]>();
    // Receipts of requests to an admitted run that no reply has settled yet, such as one whose
    // wait was aborted. Only that run's discard acknowledgment settles them all.
    const unsettled = new Set<{ run: string; confirm(): void }>();
    const toolAttempt = (run: string) => {
      const attempt = options.toolAttempt?.(run);
      if (!attempt) return undefined;
      const receipt = { run, confirm: () => attempt.confirmedSettled() };
      unsettled.add(receipt);
      return {
        attemptId: attempt.attemptId,
        confirmedSettled() {
          unsettled.delete(receipt);
          attempt.confirmedSettled();
        },
      };
    };
    let admission: Promise<string> | undefined;
    /** What the service said this run may open pages as, once it admitted or found the run. */
    let admittedIdentities: readonly BrowserIdentity[] | undefined;
    const admitted = (result: BrowserInput) => {
      const parsed = browserRunAdmittedSchema.parse(result);
      admittedIdentities = parsed.identities;
      return parsed.id;
    };
    let finished = false;
    let attemptedAdmission = false;
    let interrupted = false;
    const request = (path: string, body: BrowserInput, signal?: AbortSignal, cleanup = false) =>
      this.request(path, body, signal, cleanup);
    const admit = (signal?: AbortSignal) => {
      attemptedAdmission = true;
      const admission: RunAdmission = { sessionId, runId };
      const timeZone = options.timeZone?.();
      if (timeZone) admission.timeZone = timeZone;
      const attempt = options.admissionAttempt?.();
      return request("/runs", admission, signal).then((result) => {
        const id = admitted(result);
        attempt?.confirmedSettled();
        return id;
      });
    };
    const ownerRequest = async (
      operation: string,
      input: Record<string, BrowserInput> = {},
      signal?: AbortSignal,
    ) => {
      if (finished || interrupted) throw new Error("Browser run is unavailable.");
      if (!admission) {
        const attempt = options.admissionAttempt?.();
        admission = request("/runs/lookup", { sessionId, runId }, signal).then((result) => {
          attemptedAdmission = true;
          const id = admitted(result);
          attempt?.confirmedSettled();
          return id;
        });
      }
      const pending = admission;
      let id: string;
      try {
        id = await pending;
      } catch (error) {
        if (admission === pending) admission = undefined;
        throw error;
      }
      if (finished || interrupted || admission !== pending)
        throw new Error("Browser run is unavailable.");
      const attempt = toolAttempt(id);
      const result = await request(`/runs/${id}/${operation}`, { sessionId, ...input }, signal);
      attempt?.confirmedSettled();
      return result;
    };
    return {
      /**
       * The identities this run may open pages as, as the service admitted it, so a model is
       * offered only those. Admits the run when nothing has yet.
       */
      async identities(signal?: AbortSignal): Promise<readonly BrowserIdentity[]> {
        if (finished) throw new Error("Browser run is unavailable.");
        if (!admission) admission = admit(signal);
        const pending = admission;
        try {
          await pending;
        } catch (error) {
          if (admission === pending) admission = undefined;
          throw error;
        }
        return admittedIdentities!;
      },
      /** Trusted runtime-only path; credentials are never accepted by execute/model tools. */
      async fillPaymentCredential(
        tab: string,
        expectedOrigin: string,
        credential: BrowserPaymentCredential,
        signal?: AbortSignal,
      ) {
        await ownerRequest("fill-payment-credential", { tab, expectedOrigin, credential }, signal);
      },
      /**
       * Trusted runtime-only path: the owner's values a fill types for `%name%`, kept by the
       * service for this run and redacted from everything it returns. Replaces earlier ones.
       * Admits the run when nothing has yet, since variables come before the first page.
       */
      async setVariables(variables: BrowserVariables, signal?: AbortSignal) {
        if (finished) throw new Error("Browser run is unavailable.");
        if (!admission) admission = admit(signal);
        await ownerRequest("variables", { variables }, signal);
      },
      async handoffs(signal?: AbortSignal) {
        const result = z
          .object({ handoffs: z.array(z.json()) })
          .parse(await ownerRequest("handoffs", {}, signal));
        return result.handoffs.map(
          (handoff) => browserResultSchema.parse({ status: "needs_owner", handoff }).handoff!,
        );
      },
      async takeover(tab: string, reason: string, signal?: AbortSignal) {
        return browserResultSchema.parse({
          status: "needs_owner",
          handoff: await ownerRequest("takeover", { tab, reason }, signal),
        }).handoff!;
      },
      /** Exact in-process handoff receipts, never reconstructed from service status or a restart. */
      async handoffAttempts(tab: string, generation: number) {
        if (!handoffSettlements.has(JSON.stringify([tab, generation]))) return [];
        while (pendingReads.size) await Promise.all(pendingReads);
        return (handoffSettlements.get(JSON.stringify([tab, generation])) ?? []).flatMap(
          (receipt) => (receipt.attemptId ? [receipt.attemptId] : []),
        );
      },
      async resume(tab: string, generation: number, signal?: AbortSignal) {
        const result = z
          .object({ observation: z.json() })
          .parse(await ownerRequest("resume", { tab, generation }, signal));
        const observation = browserResultSchema.parse({
          status: "succeeded",
          observation: result.observation,
        }).observation!;
        const key = JSON.stringify([tab, generation]);
        const id = await admission;
        // The service resumes exclusively on this exact tab generation after prior work drained.
        for (const receipt of handoffSettlements.get(key) ?? [])
          if (receipt.run === id) receipt.confirm();
        handoffSettlements.delete(key);
        return observation;
      },
      async liveTabs(signal?: AbortSignal) {
        const result = z
          .object({
            tabs: z.array(
              z.object({
                id: z.string(),
                title: z.string(),
                url: z.string(),
                identity: z.enum(["owner", "agent", "temporary"]),
                control: z.enum(["agent", "pausing", "owner", "released"]),
                generation: z.number().int().nonnegative(),
                active: z.boolean(),
              }),
            ),
            handoffs: z.array(z.json()),
          })
          .parse(await ownerRequest("live-tabs", {}, signal));
        return {
          ...result,
          handoffs: result.handoffs.map(
            (handoff) => browserResultSchema.parse({ status: "needs_owner", handoff }).handoff!,
          ),
        };
      },
      async liveFrame(
        tab: string,
        after?: string,
        preview?: LiveFramePreview,
        signal?: AbortSignal,
      ) {
        const input: LiveFrameRequest = { tab };
        if (after) input.after = after;
        if (preview) input.preview = preview;
        return liveFrameSchema.parse(await ownerRequest("live-frame", input, signal));
      },
      async takeControl(tab: string, signal?: AbortSignal) {
        return browserResultSchema.parse({
          status: "needs_owner",
          handoff: await ownerRequest("take-control", { tab }, signal),
        }).handoff!;
      },
      async liveInput(
        tab: string,
        generation: number,
        frame: string,
        input: OwnerInput,
        signal?: AbortSignal,
      ) {
        z.object({ completed: z.literal(true) }).parse(
          await ownerRequest("live-input", { tab, generation, frame, input }, signal),
        );
      },
      async ownerSnapshot(tab: string, generation: number, signal?: AbortSignal) {
        return ownerSnapshotSchema.parse(
          await ownerRequest("owner-snapshot", { tab, generation }, signal),
        );
      },
      async ownerInput(
        tab: string,
        generation: number,
        snapshot: string,
        input: OwnerInput,
        signal?: AbortSignal,
      ) {
        z.object({ completed: z.literal(true) }).parse(
          await ownerRequest("owner-input", { tab, generation, snapshot, input }, signal),
        );
      },
      async uploadArtifact(artifact: { id: string; name: string; bytes: Buffer }) {
        const result = await ownerRequest("uploads", {
          artifact: {
            id: artifact.id,
            name: artifact.name,
            data: artifact.bytes.toString("base64"),
          },
        });
        return browserResultSchema.parse({ status: "succeeded", artifacts: [result] })
          .artifacts![0]!;
      },
      async execute(
        name: BrowserToolName,
        input: BrowserInput,
        signal?: AbortSignal,
      ): Promise<BrowserResult> {
        if (finished || signal?.aborted)
          return { status: "failed", message: "Browser operation is no longer admitted." };
        if (interrupted && name !== "browser_open") return interruptedTask();
        if (!admission) admission = admit(signal);
        const pending = admission;
        let id: string;
        try {
          id = await pending;
        } catch {
          if (admission === pending) admission = undefined;
          return { status: "failed", message: "Browser run could not be admitted." };
        }
        if (finished || signal?.aborted)
          return { status: "failed", message: "Browser operation was cancelled before dispatch." };
        const attempt = toolAttempt(id);
        const readOnly = [
          "browser_observe",
          "browser_tabs",
          "browser_accounts",
          "browser_login_target",
        ].includes(name);
        const reading = readOnly ? Promise.withResolvers<void>() : undefined;
        if (reading) pendingReads.add(reading.promise);
        try {
          const result = browserResultSchema.parse(
            await request(`/runs/${id}/tools`, { sessionId, name, input }, signal),
          );
          if (admission === pending) interrupted = false;
          if (result.status === "succeeded" || (readOnly && result.status !== "uncertain"))
            attempt?.confirmedSettled();
          if (result.status === "failed" && result.tab && attempt && !readOnly) {
            const held = failedSettlements.get(result.tab) ?? [];
            held.push({ run: id, confirm: attempt.confirmedSettled });
            failedSettlements.set(result.tab, held);
          }
          const observed = z.object({ tab: z.string() }).safeParse(input).data?.tab;
          if (
            name === "browser_observe" &&
            result.status === "succeeded" &&
            result.tab === observed &&
            observed
          ) {
            // Observe takes the same tab's exclusive queue after the returned failed request.
            for (const receipt of failedSettlements.get(observed) ?? [])
              if (receipt.run === id) receipt.confirm();
            failedSettlements.delete(observed);
          }
          if (result.status === "needs_owner" && result.handoff?.taskId === id && attempt) {
            const key = JSON.stringify([result.handoff.tab, result.handoff.generation]);
            const held = handoffSettlements.get(key) ?? [];
            held.push({ run: id, attemptId: attempt.attemptId, confirm: attempt.confirmedSettled });
            handoffSettlements.set(key, held);
          }
          return result;
        } catch (error) {
          if (error instanceof BrowserRequestError && error.status === 404) {
            if (admission === pending) {
              admission = undefined;
              interrupted = true;
            }
            return interruptedTask();
          }
          const cause = interruptionCause(z.instanceof(Error).safeParse(error).data);
          console.warn(`Browser tool ${name} was interrupted: ${cause}.`);
          return {
            status: "uncertain",
            message: `Browser connection was interrupted (${cause}). Observe the tab and check effects before repeating an action.`,
          };
        } finally {
          if (reading) {
            pendingReads.delete(reading.promise);
            reading.resolve();
          }
        }
      },
      async readArtifact(artifactId: string, signal?: AbortSignal) {
        if (!admission) throw new Error("Browser run is unavailable.");
        const id = await admission;
        const attempt = toolAttempt(id);
        const result = z
          .object({ data: z.string() })
          .parse(
            await request(
              `/runs/${id}/artifacts/${encodeURIComponent(artifactId)}`,
              { sessionId },
              signal,
            ),
          );
        attempt?.confirmedSettled();
        return Buffer.from(result.data, "base64");
      },
      async discard(signal?: AbortSignal) {
        const lookup = options.admissionAttempt?.();
        let attempt: ReturnType<typeof toolAttempt>;
        try {
          const id = admission
            ? await admission
            : z
                .object({ id: z.string().uuid() })
                .parse(await request("/runs/lookup", { sessionId, runId }, signal, true)).id;
          lookup?.confirmedSettled();
          attempt = toolAttempt(id);
          z.object({ discarded: z.literal(true) }).parse(
            await request(`/runs/${id}/discard`, { sessionId }, signal, true),
          );
          attempt?.confirmedSettled();
          // The service acknowledges a discard only after every request of the run returned.
          for (const receipt of unsettled)
            if (receipt.run === id) {
              unsettled.delete(receipt);
              receipt.confirm();
            }
        } catch (error) {
          if (!(error instanceof BrowserRequestError && error.status === 404)) throw error;
          // Only these requests settled. This never confirms prior tools or another incarnation.
          lookup?.confirmedSettled();
          attempt?.confirmedSettled();
        } finally {
          finished = true;
        }
      },
      async finish() {
        finished = true;
        if (!attemptedAdmission) return;
        if (interrupted && !admission) return;
        // Admission is idempotent by session/run, including when its original response was lost.
        const id = await (admission ?? admit()).catch(() => admit());
        admission = Promise.resolve(id);
        try {
          await request(`/runs/${id}/finish`, { sessionId });
        } catch (error) {
          if (!(error instanceof BrowserRequestError && error.status === 404)) throw error;
        }
      },
    };
  }

  private async request(
    path: string,
    body: BrowserInput,
    signal?: AbortSignal,
    cleanup = false,
  ): Promise<BrowserInput> {
    const signals = [
      AbortSignal.timeout(45_000),
      cleanup ? this.cleanup.signal : this.requests.signal,
    ];
    if (signal) signals.push(signal);
    const traceparent = this.options.traceparent?.();
    const headers = new Headers({
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json",
    });
    if (traceparent) headers.set("traceparent", traceparent);
    const activeSignal = AbortSignal.any(signals);
    activeSignal.throwIfAborted();
    const response = await this.fetcher(new URL(path, this.origin), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: activeSignal,
    });
    if (!response.ok) {
      if (response.status === 404) {
        const missing = z
          .object({ error: z.literal("Run unavailable.") })
          .safeParse(await response.json().catch(() => null));
        if (missing.success) throw new BrowserRunUnavailableError();
      }
      if (
        response.status === 409 &&
        z
          .object({ code: z.literal("owner-input-not-dispatched") })
          .safeParse(await response.json().catch(() => null)).success
      )
        throw new OwnerInputNotDispatchedError();
      const failure =
        response.status === 400
          ? z
              .object({ code: z.literal("browser-failure"), error: z.string().min(1).max(1_000) })
              .safeParse(await response.json().catch(() => null)).data
          : undefined;
      throw new BrowserRequestError(response.status, failure?.error);
    }
    return z.json().parse(await response.json());
  }
}

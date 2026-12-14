import { paymentFillRequestSchema, variablesRequestSchema } from "./credential-operation";
import { browserArtifactTransferSchema } from "./artifact-transfer";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  browserTools,
  type BrowserCapability,
  type BrowserResult,
  type BrowserObservation,
  type BrowserIdentity,
  type BrowserHandoff,
  type BrowserArtifact,
  liveFramePreviewSchema,
} from "@quietlabs/browser-contract";
import { BrowserFailure, type BrowserModule } from "../module";
import {
  OwnerInputNotDispatchedError,
  ownerInputSchema,
  type OwnerSnapshot,
} from "@quietlabs/browser-contract";
import type { Tracer } from "../tracing";

const admissionSchema = z
  .object({ sessionId: z.string().min(1).max(200), runId: z.string().min(1).max(200) })
  .strict();
/** A time zone name the runtime's Intl accepts, normally IANA such as Europe/Budapest. */
const timeZoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "Use an IANA time zone name such as Europe/Budapest.");
/** Admitting a run may name the owner's time zone, which the run's new contexts run in. */
const runSchema = admissionSchema.extend({ timeZone: timeZoneSchema.optional() }).strict();
const toolName = z.custom<keyof typeof browserTools>(
  (value) => z.string().safeParse(value).success && Object.hasOwn(browserTools, String(value)),
);
const actionSchema = z.object({ sessionId: z.string(), name: toolName, input: z.json() }).strict();
const sessionSchema = z.object({ sessionId: z.string() }).strict();
/** A request to an admitted run: its session, and the operation's own fields. */
const runRequestSchema = sessionSchema.passthrough();
type RunRequest = z.infer<typeof runRequestSchema>;

/** The body of a successful route request. */
type RouteResult =
  | BrowserResult
  | BrowserArtifact
  | BrowserHandoff
  | { handoffs: BrowserHandoff[] }
  | OwnerSnapshot
  | { completed: boolean }
  | { discarded: boolean }
  | RunAdmitted
  | { finished: boolean }
  | { data: string }
  | { observation: BrowserObservation };

/** What admitting a run, or looking it up, replies: its id and the identities it may open pages as. */
type RunAdmitted = { id: string; identities: BrowserIdentity[] };

/** An admitted run, with the requests it is serving and the discard that ends it. */
type Run = {
  sessionId: string;
  runId: string;
  capability: BrowserCapability;
  identities: readonly BrowserIdentity[];
  finishedAt?: number;
  active: Set<Promise<unknown>>;
  /** Aborted once a discard starts; the run admits nothing more until a discard succeeds. */
  stop: AbortController;
  discarding?: Promise<void>;
};

/** The body of a refused or failed route request. */
type RouteFailure = { error: string; code?: "owner-input-not-dispatched" | "browser-failure" };

/**
 * The browser service's HTTP API as a Web handler. It knows nothing about listeners or bearer
 * tokens: the host authenticates requests before dispatching to `handle`.
 */
export function createBrowserRoutes(options: {
  module: BrowserModule;
  identities(sessionId: string): readonly BrowserIdentity[];
  /** Joins each tool call's spans to the `traceparent` its request carried. */
  tracer?: Tracer;
}) {
  const runs = new Map<string, Run>();
  /**
   * A discard reply is the run's termination receipt: it is sent only after every request the
   * run admitted has returned, so a client may treat it as settling requests whose replies it
   * gave up waiting for.
   */
  function discardRun(id: string, run: Run) {
    run.discarding ??= (async () => {
      try {
        run.stop.abort(new Error("Run is being discarded."));
        try {
          await options.module.dispose(id);
        } finally {
          while (run.active.size) await Promise.allSettled(run.active);
        }
        runs.delete(id);
      } catch (error) {
        // A failed disposal keeps the run, still refusing requests, so a later discard tries again.
        run.discarding = undefined;
        throw error;
      }
    })();
    return run.discarding;
  }
  async function handle(request: Request, signal: AbortSignal = request.signal): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const traceparent = options.tracer
      ? z.string().safeParse(request.headers.get("traceparent") ?? undefined).data
      : undefined;
    try {
      const path = new URL(request.url).pathname.split("/").filter(Boolean);
      const body = await readJson(request, path[2] === "uploads" ? 36_000_000 : 1_000_000);
      let result: RouteResult;
      if (path.length === 2 && path[0] === "runs" && path[1] === "lookup") {
        const { sessionId, runId } = admissionSchema.parse(body);
        const existing = [...runs].find(
          ([, run]) => run.sessionId === sessionId && run.runId === runId && !run.finishedAt,
        );
        if (!existing) {
          return json(404, { error: "Run unavailable." });
        }
        result = { id: existing[0], identities: [...existing[1].identities] };
      } else if (path.length === 1 && path[0] === "runs") {
        const { sessionId, runId, timeZone } = runSchema.parse(body);
        for (const [id, run] of runs) {
          if (run.finishedAt && Date.now() - run.finishedAt > 24 * 60 * 60_000) {
            await discardRun(id, run);
          }
        }
        const existing = [...runs].find(
          ([, run]) => run.sessionId === sessionId && run.runId === runId,
        );
        // A run admitted again keeps the zone it was first admitted with.
        if (existing) {
          if (existing[1].finishedAt) throw new Error("Run is finished.");
          if (existing[1].stop.signal.aborted) throw new Error("Run is being discarded.");
          result = { id: existing[0], identities: [...existing[1].identities] };
        } else {
          if (runs.size >= 100) throw new Error("Browser capacity reached.");
          const id = randomUUID();
          const identities = options.identities(sessionId);
          const capability = options.module.bind(id, identities, { timeZone });
          runs.set(id, {
            sessionId,
            runId,
            capability,
            identities,
            active: new Set(),
            stop: new AbortController(),
          });
          result = { id, identities: [...identities] };
        }
      } else {
        const id = path[1] ?? "";
        const run = runs.get(id);
        const input = runRequestSchema.parse(body);
        const { sessionId } = input;
        if (path[0] !== "runs" || !run || run.sessionId !== sessionId) {
          return json(404, { error: "Run unavailable." });
        }
        if (path.length === 3 && path[2] === "discard") {
          sessionSchema.parse(body);
          await discardRun(id, run);
          return json(200, { discarded: true });
        }
        if (run.stop.signal.aborted) return json(404, { error: "Run unavailable." });
        const operation = operate(
          id,
          run,
          path,
          input,
          AbortSignal.any([signal, run.stop.signal]),
          traceparent,
        );
        run.active.add(operation);
        try {
          const outcome = await operation;
          if (outcome instanceof Response) return outcome;
          result = outcome;
        } finally {
          run.active.delete(operation);
        }
      }
      return json(200, result);
    } catch (error) {
      if (error instanceof OwnerInputNotDispatchedError)
        return json(409, { code: "owner-input-not-dispatched", error: error.message });
      if (error instanceof BrowserFailure)
        return json(400, { code: "browser-failure", error: error.message });
      return json(400, { error: "Browser request failed." });
    }
  }

  /** One request of an admitted run, which a discard joins before it replies. */
  async function operate(
    id: string,
    run: Run,
    path: string[],
    body: RunRequest,
    signal: AbortSignal,
    traceparent: string | undefined,
  ): Promise<RouteResult | Response> {
    if (path.length === 3 && path[2] === "fill-payment-credential" && !run.finishedAt) {
      const { tab, expectedOrigin, credential } = paymentFillRequestSchema.parse(body);
      await options.module.fillPaymentCredential(id, tab, expectedOrigin, credential);
      return { completed: true };
    }
    if (path.length === 3 && path[2] === "variables" && !run.finishedAt) {
      const { variables } = variablesRequestSchema.parse(body);
      options.module.setVariables(id, variables);
      return { completed: true };
    }
    if (path.length === 3 && path[2] === "tools" && !run.finishedAt) {
      const { name, input } = actionSchema.parse(body);
      const execute = () => run.capability.execute(name, input, signal);
      return options.tracer && traceparent
        ? await options.tracer.withRemoteParent(traceparent, execute)
        : await execute();
    }
    if (path.length === 3 && path[2] === "finish") {
      sessionSchema.parse(body);
      if (!run.finishedAt) {
        await options.module.finish(id);
        run.finishedAt = Date.now();
      }
      return { finished: true };
    }
    if (path.length === 4 && path[2] === "artifacts") {
      sessionSchema.parse(body);
      const data = (await options.module.readArtifact(id, path[3]!)).toString("base64");
      return browserArtifactTransferSchema.parse({
        version: 2,
        data,
        ...options.module.artifactMetadata(id, path[3]!),
      });
    }
    if (path.length === 3 && path[2] === "resume" && !run.finishedAt) {
      const { tab, generation } = sessionSchema
        .extend({ tab: z.string(), generation: z.number().int().nonnegative() })
        .strict()
        .parse(body);
      return { observation: await options.module.resume(id, tab, generation) };
    }
    if (path.length === 3 && path[2] === "handoffs" && !run.finishedAt) {
      sessionSchema.parse(body);
      return { handoffs: options.module.handoffs(id) };
    }
    if (path.length === 3 && path[2] === "takeover" && !run.finishedAt) {
      const { tab, reason } = sessionSchema
        .extend({ tab: z.string(), reason: z.string().min(1).max(1000) })
        .strict()
        .parse(body);
      return await options.module.takeover(id, tab, reason);
    }
    if (path.length === 3 && path[2] === "live-tabs" && !run.finishedAt) {
      sessionSchema.parse(body);
      return await options.module.liveTabs(id);
    }
    if (path.length === 3 && path[2] === "live-frame" && !run.finishedAt) {
      const { tab, after, preview } = sessionSchema
        .extend({
          tab: z.string(),
          after: z.string().uuid().optional(),
          preview: liveFramePreviewSchema.optional(),
        })
        .strict()
        .parse(body);
      return await options.module.liveFrame(id, tab, after, preview);
    }
    if (path.length === 3 && path[2] === "take-control" && !run.finishedAt) {
      const { tab } = sessionSchema.extend({ tab: z.string() }).strict().parse(body);
      return await options.module.takeControl(id, tab);
    }
    if (path.length === 3 && path[2] === "live-input" && !run.finishedAt) {
      const { tab, generation, frame, input } = sessionSchema
        .extend({
          tab: z.string(),
          generation: z.number().int().nonnegative(),
          frame: z.string().uuid(),
          input: ownerInputSchema,
        })
        .strict()
        .parse(body);
      await options.module.liveInput(id, tab, generation, frame, input);
      return { completed: true };
    }
    if (path.length === 3 && path[2] === "owner-snapshot" && !run.finishedAt) {
      const { tab, generation } = sessionSchema
        .extend({ tab: z.string(), generation: z.number().int().nonnegative() })
        .strict()
        .parse(body);
      return await options.module.ownerSnapshot(id, tab, generation);
    }
    if (path.length === 3 && path[2] === "owner-input" && !run.finishedAt) {
      const { tab, generation, snapshot, input } = sessionSchema
        .extend({
          tab: z.string(),
          generation: z.number().int().nonnegative(),
          snapshot: z.string().uuid(),
          input: ownerInputSchema,
        })
        .strict()
        .parse(body);
      await options.module.ownerInput(id, tab, generation, snapshot, input);
      return { completed: true };
    }
    if (path.length === 3 && path[2] === "uploads" && !run.finishedAt) {
      const { artifact } = sessionSchema
        .extend({
          artifact: z
            .object({
              id: z.string().uuid(),
              name: z.string().min(1).max(1000),
              data: z.base64().max(35_000_000),
            })
            .strict(),
        })
        .strict()
        .parse(body);
      return await options.module.importArtifact(id, {
        id: artifact.id,
        name: artifact.name,
        bytes: Buffer.from(artifact.data, "base64"),
      });
    }
    return json(409, { error: "Operation unavailable." });
  }
  return { handle };
}

function json(status: number, value: RouteResult | RouteFailure) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readJson(request: Request, maximum: number) {
  const chunks: Uint8Array[] = [];
  const reader = request.body?.getReader();
  let size = 0;
  if (reader)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new Error("Request too large.");
      }
      chunks.push(value);
    }
  return JSON.parse(Buffer.concat(chunks).toString());
}

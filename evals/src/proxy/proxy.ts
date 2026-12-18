/**
 * The one door every arm's model traffic goes through. It listens on loopback, forwards each
 * request to the Codex backend with the owner's access token, meters what the reply billed at the
 * list price, appends it to the run's ledger, keeps the request and the raw reply as the run's
 * trace, and refuses a request, before sending it, once the request could take the run past its
 * cap. Arms never see the access token: each run gets its own proxy token, so the ledger knows
 * whose call it was and an arm cannot reach the backend another way with the owner's sign-in.
 *
 * Three routes, one per dialect the arms speak:
 * - `POST /v1/responses`, the Responses API as api.openai.com serves it (Quiet's AI SDK model and
 *   browser-use's Pydantic AI model), streamed or not. The proxy rewrites it for Codex.
 * - `POST /backend-api/codex/responses`, the Codex backend's own route (pi-ai's `openai-codex`
 *   transport, which browser-use-pi uses), forwarded unchanged apart from zstd decoding.
 * - `POST /v1/chat/completions`, Chat Completions, forwarded unchanged to OpenCode Go with the
 *   owner's key and the run's session header (`chat/protocol.ts`).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { z } from "zod";
import { LIVE_MODEL, type openLive } from "../gemini-live";
import type { SocketTiming } from "../codex/realtime-socket";
import {
  costOf,
  meteredModel,
  type ModelPrice,
  priceOf,
  SpendCapReached,
  type SpendMeter,
} from "../spend-guard";
import {
  type CodexCredential,
  ResponseStream,
  responsesRequest,
  SseSplitter,
  sseFrame,
  toCodexRequest,
  type Usage,
} from "../codex/protocol";
import { environmentText } from "../evidence";
import { ChatReply, chatEnvironmentText, chatRequest, SESSION_HEADER } from "../chat/protocol";

type Route = "responses" | "codex" | "chat";

/**
 * A 429 that says a plan's usage allowance is spent rather than that calls came too fast: OpenCode
 * Go's "usage limit reached (5-hour, resets in 56m)", which failed all 144 runs of batch
 * 2026-11-22T14-14-49.696Z within seconds while the judge still graded every one.
 */
const QUOTA_SPENT = /usage limit|quota|billing/iu;

/** Who a run is, for the ledger. */
export type RunIdentity = { run: string; arm: string; scenario: string; repetition: number };

/** One line of the ledger: a request the proxy received and what came of it. */
type ResponseTiming = Partial<SocketTiming> & {
  fallbackReason?: string;
  /** Unix milliseconds for alignment with browser spans, including streamed tool overlap. */
  receivedAtMs?: number;
  dispatchedAtMs?: number;
  observerStartedAtMs?: number;
  observerMs?: number;
  transport?: "websocket" | "http";
  firstDeltaMs?: number;
  check?: boolean;
};

export type LedgerEntry = RunIdentity &
  ResponseTiming & {
    at: string;
    sequence: number;
    route: Route;
    model: string;
    effort: string | null;
    /** The paid service tier a call asked for, such as `priority` (Codex's fast mode), metered at its price. */
    serviceTier?: string;
    outcome: "ok" | "refused-cap" | "upstream-error" | "stream-error" | "bad-request";
    status: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    /**
     * False when the reply never said what it billed: the tokens and `usd` are then 0, and the
     * spend cap counts the call at `unmeteredUsd` instead.
     */
    usageReported: boolean;
    audioOutputTokens?: number;
    /** What the call cost by the usage its reply reported; 0 when it reported none. */
    usd: number;
    /**
     * For a call whose reply reported no usage, what the spend cap counts it at: its bound, the
     * most it could have billed. It is in `totalUsd`, never in an arm's cost.
     */
    unmeteredUsd?: number;
    /** What the proxy held against the cap for this call before it was sent. */
    reservedUsd: number;
    /** The run's spend after this call as the spend cap counts it, all arms together. */
    totalUsd: number;
    milliseconds: number;
    requestBytes: number;
    error?: string;
  };

export type ScopeSummary = {
  calls: number;
  /** The scope's cost by the usage its replies reported. */
  usd: number;
  /** Calls whose replies reported no usage, which `usd` leaves out (`LedgerEntry.usageReported`). */
  unmeteredCalls: number;
  /** What the spend cap counted those calls at. */
  unmeteredUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  efforts: string[];
  refusedForCap: boolean;
  upstreamErrors: string[];
  /** Every text the environment put in front of the model (`evidence.ts`). */
  environment: string[];
  /** The tool calls each reply made, by the request's sequence number: the agent's actions. */
  actions: { request: number; calls: string[] }[];
};

export type ProxyScope = {
  /** The bearer token this run's arm sends; shaped as a JWT, see `scopeToken`. */
  token: string;
  /** Base URL for an api.openai.com client: `<origin>/v1`. */
  responsesUrl: string;
  /** Base URL for a Codex client that appends `/codex/responses`: `<origin>/backend-api`. */
  codexBaseUrl: string;
  /** Base URL for a Chat Completions client: `<origin>/v1`, the same as `responsesUrl`. */
  chatUrl: string;
  close(): ScopeSummary;
};

/** What a scope may change about how its requests are handled. */
export type ScopeOptions = {
  live?: ReturnType<typeof openLive>;
  /** Exclusive to this run's acting model. Checks and grading keep their own transport. */
  agentSocket?: (
    body: string,
    signal: AbortSignal,
    sent: (timing: SocketTiming) => void,
  ) => Promise<Response | undefined>;
  /** The one model this scope may ask for; the proxy's own by default. */
  model?: string;
  /**
   * Awaited before each request is forwarded, with its sequence number: while the arm waits on
   * the model, its browser is still, so a look taken here shows what the model is deciding on.
   */
  beforeForward?: (request: number) => Promise<unknown>;
  /**
   * A paid service tier, such as `priority` (Codex's fast mode), set on each of the scope's
   * Responses requests that names none, so every arm of a batch runs at the same tier whether or
   * not its own client can ask for one.
   */
  serviceTier?: string;
};

type Scope = {
  live?: ScopeOptions["live"];
  agentSocket?: ScopeOptions["agentSocket"];
  identity: RunIdentity;
  traceDirectory: string;
  model: string;
  price: ModelPrice;
  beforeForward?: ScopeOptions["beforeForward"];
  serviceTier?: string;
  summary: Omit<ScopeSummary, "efforts" | "environment"> & {
    efforts: Set<string>;
    environment: Set<string>;
  };
};

/** The account id pi-ai reads from a Codex access token's claims (`extractAccountId`). */
const ACCOUNT_CLAIM = "https://api.openai.com/auth";

/**
 * A random secret in the form of an unsigned JWT, because pi-ai's Codex transport reads the
 * account id from its token's claims before it sends anything; the proxy compares the whole token.
 */
function scopeToken(run: string) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { [ACCOUNT_CLAIM]: { chatgpt_account_id: "quiet-benchmark-proxy" }, run };
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.${randomBytes(32).toString("base64url")}`;
}

/** The most one call can bill: request bytes over three for input (images err high), all output. */
function boundOf(model: string, requestBytes: number) {
  return {
    inputTokens: Math.ceil(requestBytes / 3),
    outputTokens: priceOf(model)?.maxOutputTokens ?? 128_000,
  };
}

/** What a refused upstream request counts at: its input and a little output, as the spend guard does. */
const REFUSED_OUTPUT_TOKENS = 2_000;

function errorBody(code: string, message: string) {
  return JSON.stringify({ error: { message, type: code, code } });
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  let raw = Buffer.concat(chunks);
  if (request.headers["content-encoding"]?.trim().toLowerCase() === "zstd")
    raw = zstdDecompressSync(raw);
  return raw.toString("utf8");
}

const effortOf = z
  .object({ reasoning: z.object({ effort: z.string().nullish() }).nullish() })
  .transform((body) => body.reasoning?.effort ?? null);

const toolCall = z.union([
  z.object({ type: z.literal("function_call"), name: z.string(), arguments: z.string() }).loose(),
  z.object({ type: z.literal("custom_tool_call"), name: z.string(), input: z.string() }).loose(),
]);

/** The tool calls a finished reply made, each as its name and its arguments as sent. */
function toolCallsOf(stream: ResponseStream): string[] {
  let completed: unknown;
  try {
    completed = stream.completed();
  } catch {
    return [];
  }
  const output = z.object({ output: z.array(z.unknown()) }).safeParse(completed).data?.output;
  return (output ?? []).flatMap((item) => {
    const call = toolCall.safeParse(item).data;
    if (!call) return [];
    return [`${call.name} ${call.type === "function_call" ? call.arguments : call.input}`];
  });
}

export async function startProxy(options: {
  /** The Codex backend: `https://chatgpt.com/backend-api/codex`, or a fake one. */
  upstream: string;
  /** The owner's Codex sign-in; without it the Responses routes refuse every request. */
  credential?: CodexCredential;
  /** A Chat Completions backend and its key; without it `/v1/chat/completions` refuses. */
  chat?: { upstream: string; key: string };
  /** The only model an arm may ask for. */
  model: string;
  meter: SpendMeter;
  ledgerPath: string;
  onResponseStage?: (stage: "sent" | "headers") => void;
  /** Called once, when the first request is refused for the cap. */
  onCapReached?: (error: SpendCapReached) => void;
}) {
  const scopes = new Map<string, Scope>();
  const listedPrice = (model: string): ModelPrice => {
    const listed = priceOf(model);
    if (!listed) throw new Error(`No list price for ${model} in the spend guard's table.`);
    return listed;
  };
  const defaultPrice = listedPrice(options.model);
  let sequence = 0;
  let capReached = false;
  let upstreamAuthFailed = false;
  /** The provider's message when it said the plan's usage is spent, which no retry clears. */
  let quotaSpent: string | undefined;

  const ledger = (
    scope: Scope,
    entry: Omit<LedgerEntry, keyof RunIdentity | "totalUsd" | "at">,
  ) => {
    const line: LedgerEntry = {
      at: new Date().toISOString(),
      ...scope.identity,
      ...entry,
      totalUsd: options.meter.spent,
    };
    appendFileSync(options.ledgerPath, JSON.stringify(line) + "\n", { mode: 0o600 });
    const summary = scope.summary;
    summary.calls += 1;
    summary.usd += entry.usd;
    if (!entry.usageReported) {
      summary.unmeteredCalls += 1;
      summary.unmeteredUsd += entry.unmeteredUsd ?? 0;
    }
    summary.inputTokens += entry.inputTokens;
    summary.cachedInputTokens += entry.cachedInputTokens;
    summary.outputTokens += entry.outputTokens;
  };

  const ROUTES: Record<string, Route> = {
    "/v1/responses": "responses",
    "/backend-api/codex/responses": "codex",
    "/v1/chat/completions": "chat",
  };

  /** One received request, once its scope is known: what both dialects' handling shares. */
  type Call = {
    timing?: ResponseTiming;
    scope: Scope;
    route: Route;
    number: number;
    started: number;
    requestBytes: number;
    response: ServerResponse;
  };

  /** Answers `call` with an error before anything is sent upstream, and ledgers it. */
  const refuse = (call: Call, status: number, code: string, message: string) => {
    ledger(call.scope, {
      sequence: call.number,
      route: call.route,
      model: call.scope.model,
      effort: null,
      outcome: "bad-request",
      status,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      usageReported: true,
      usd: 0,
      reservedUsd: 0,
      milliseconds: Date.now() - call.started,
      requestBytes: call.requestBytes,
      error: message,
    });
    call.response.writeHead(status, { "content-type": "application/json" });
    call.response.end(errorBody(code, message));
  };

  /**
   * Keeps the request as the run's trace, waits for the look taken before it, and holds the most
   * it can bill against the cap. Returns how to settle it, or undefined once it has answered the
   * arm with the cap's refusal.
   */
  async function admit(
    call: Call,
    effort: string | null,
    upstreamText: string,
    check: boolean,
    serviceTier: string | null = null,
    providerModel = call.scope.model,
  ) {
    const { scope, route, number, started, requestBytes } = call;
    // A call that asks for a paid service tier is metered at its price; the ledger says so.
    const metered = meteredModel(providerModel, serviceTier);
    const price = priceOf(metered) ?? scope.price;
    const tier = serviceTier ? { serviceTier } : {};
    if (effort) scope.summary.efforts.add(effort);
    if (scope.beforeForward) {
      const observerStartedAtMs = Date.now();
      const observing = performance.now();
      await scope.beforeForward(number).catch(() => {});
      call.timing = { observerStartedAtMs, observerMs: performance.now() - observing };
    }
    const model = join(scope.traceDirectory, "model");
    mkdirSync(model, { recursive: true, mode: 0o700 });
    writeFileSync(join(model, `${number}-request.json`), upstreamText, { mode: 0o600 });

    const bound =
      providerModel === LIVE_MODEL
        ? { inputTokens: 131072, outputTokens: 1024, audioOutputTokens: 1024 }
        : boundOf(metered, Buffer.byteLength(upstreamText));
    let reservation: Awaited<ReturnType<SpendMeter["reserve"]>>;
    try {
      reservation = await options.meter.reserve(metered, bound);
    } catch (error) {
      if (!(error instanceof SpendCapReached)) throw error;
      scope.summary.refusedForCap = true;
      ledger(scope, {
        sequence: number,
        route,
        model: providerModel,
        effort,
        ...tier,
        outcome: "refused-cap",
        status: 402,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        usageReported: true,
        usd: 0,
        reservedUsd: 0,
        milliseconds: Date.now() - started,
        requestBytes,
        error: error.message,
      });
      if (!capReached) {
        capReached = true;
        options.onCapReached?.(error);
      }
      call.response.writeHead(402, { "content-type": "application/json" });
      call.response.end(
        errorBody("spend_cap_reached", `${error.message} The proxy refused it unsent.`),
      );
      return undefined;
    }
    if (!reservation) throw new Error("The spend meter admitted nothing without an abort signal.");
    const held = reservation;

    const abort = new AbortController();
    call.response.on("close", () => {
      if (!call.response.writableFinished) abort.abort(new Error("The arm closed its connection."));
    });
    const settle = (
      outcome: LedgerEntry["outcome"],
      status: number,
      usage: Usage | undefined,
      error?: string,
    ) => {
      // A reply without usage is held at its bound against the cap, which must stay
      // conservative, and reported as unmetered rather than as the arm's cost.
      const worst = {
        ...bound,
        inputTokens: bound.inputTokens,
        cachedInputTokens: 0,
        outputTokens: outcome === "upstream-error" ? REFUSED_OUTPUT_TOKENS : bound.outputTokens,
      };
      options.meter.settle(held, usage, worst);
      if (error) scope.summary.upstreamErrors.push(`${status}: ${error.slice(0, 500)}`);
      ledger(scope, {
        sequence: number,
        route,
        model: providerModel,
        effort,
        ...tier,
        outcome,
        status,
        ...(usage ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }),
        usageReported: usage !== undefined,
        usd: usage ? costOf(price, usage) : 0,
        ...(usage ? {} : { unmeteredUsd: costOf(price, worst) }),
        reservedUsd: held.usd,
        ...call.timing,
        milliseconds: Date.now() - started,
        requestBytes,
        ...(error ? { error } : {}),
      });
    };
    const keep = (calls: string[]) => {
      if (calls.length && !check) scope.summary.actions.push({ request: number, calls });
    };
    return { model, abort, settle, keep };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const route = request.method === "POST" ? ROUTES[request.url ?? ""] : undefined;
    if (!route) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(
        errorBody(
          "not_found",
          `The benchmark proxy serves POST ${Object.keys(ROUTES).join(", ")}, not ${request.method} ${request.url}.`,
        ),
      );
      return;
    }
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    const scope = token ? scopes.get(token) : undefined;
    if (!scope) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(errorBody("invalid_api_key", "Unknown benchmark proxy token."));
      return;
    }
    const started = Date.now();
    const number = ++sequence;
    const text = await readBody(request);
    const call: Call = {
      scope,
      route,
      number,
      started,
      requestBytes: Buffer.byteLength(text),
      response,
    };
    // An agent's check of its own work quotes the agent's answer back to the model: it is not
    // something the environment showed, and its calls are not actions on the page.
    const check = request.headers["x-bench-purpose"] === "check";
    if (route === "chat") return forwardChat(call, text, check);
    return forwardCodex(call, text, check, request);
  }

  /** A Chat Completions request, forwarded as sent with the owner's key and a session header. */
  async function forwardChat(call: Call, text: string, check: boolean) {
    const { scope, response } = call;
    if (!options.chat) {
      refuse(call, 503, "no_chat_upstream", "This benchmark has no Chat Completions backend.");
      return;
    }
    let parsed: z.infer<typeof chatRequest>;
    try {
      parsed = chatRequest.parse(JSON.parse(text));
    } catch (error) {
      refuse(call, 400, "invalid_request", `Not a Chat Completions request body: ${String(error)}`);
      return;
    }
    if (parsed.model !== scope.model) {
      refuse(
        call,
        400,
        "model_not_allowed",
        `This benchmark scope uses ${scope.model}; the request asked for ${parsed.model}.`,
      );
      return;
    }
    // A streamed reply reports its usage only when asked to.
    const body = parsed.stream
      ? {
          ...parsed,
          stream_options: {
            ...z.record(z.string(), z.json()).safeParse(parsed.stream_options).data,
            include_usage: true,
          },
        }
      : parsed;
    const upstreamText = JSON.stringify(body);
    if (!check) for (const text of chatEnvironmentText(parsed)) scope.summary.environment.add(text);
    const admitted = await admit(call, parsed.reasoning_effort ?? null, upstreamText, check);
    if (!admitted) return;
    const { model, abort, settle, keep } = admitted;

    let upstream: Response;
    try {
      upstream = await fetch(`${options.chat.upstream}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.chat.key}`,
          "content-type": "application/json",
          // One session per conversation: a run's own requests, and its checks' apart from them.
          [SESSION_HEADER]: `${scope.identity.run}${check ? ":checks" : ""}`,
        },
        body: upstreamText,
        signal: abort.signal,
      });
    } catch (error) {
      settle("stream-error", 502, undefined, String(error));
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "application/json" });
        response.end(errorBody("upstream_unreachable", `The chat backend: ${String(error)}`));
      }
      return;
    }
    if (!upstream.ok || !upstream.body) {
      const failure = await upstream.text();
      if (upstream.status === 401 || upstream.status === 403) upstreamAuthFailed = true;
      if (upstream.status === 429 && QUOTA_SPENT.test(failure))
        quotaSpent ??= failure.slice(0, 300);
      writeFileSync(join(model, `${call.number}-response.txt`), failure, { mode: 0o600 });
      settle("upstream-error", upstream.status, undefined, failure.slice(0, 2_000));
      response.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
      });
      response.end(failure);
      return;
    }
    const reply = new ChatReply();
    const raw: Buffer[] = [];
    response.writeHead(200, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      ...(parsed.stream ? { "cache-control": "no-cache", connection: "keep-alive" } : {}),
    });
    let failure: unknown;
    try {
      for await (const chunk of upstream.body) {
        raw.push(Buffer.from(chunk));
        if (parsed.stream) reply.push(chunk);
        response.write(chunk);
      }
      if (parsed.stream) reply.end();
      else reply.whole(Buffer.concat(raw).toString("utf8"));
    } catch (error) {
      failure = error;
    }
    writeFileSync(
      join(model, `${call.number}-response.${parsed.stream ? "sse" : "json"}`),
      Buffer.concat(raw),
      { mode: 0o600 },
    );
    if (failure !== undefined) {
      settle("stream-error", 502, reply.usage, String(failure));
      response.destroy();
      return;
    }
    keep(reply.toolCalls());
    // OpenCode can answer 200 with an error in place of a reply.
    const error = reply.error === undefined ? undefined : JSON.stringify(reply.error);
    settle(reply.usage && !error ? "ok" : "stream-error", 200, reply.usage, error);
    response.end();
  }

  /** A Responses request, rewritten for Codex, or a Codex request forwarded as sent. */
  async function forwardCodex(
    call: Call,
    text: string,
    check: boolean,
    request: IncomingMessage,
  ): Promise<void> {
    const { scope, route, response } = call;
    const credential = options.credential;
    if (!credential) {
      refuse(call, 503, "no_codex_upstream", "This benchmark has no Codex sign-in.");
      return;
    }
    let parsed: z.infer<typeof responsesRequest>;
    try {
      parsed = responsesRequest.parse(JSON.parse(text));
    } catch (error) {
      refuse(call, 400, "invalid_request", `Not a Responses API request body: ${String(error)}`);
      return;
    }
    if (parsed.model !== scope.model) {
      refuse(
        call,
        400,
        "model_not_allowed",
        `This benchmark scope uses ${scope.model}; the request asked for ${parsed.model}.`,
      );
      return;
    }
    const clientStreams = route === "codex" || parsed.stream === true;
    const converted = route === "codex" ? parsed : toCodexRequest(parsed);
    // Without a prompt_cache_key the backend picks a random one per request, so a run's requests
    // rarely reach the cache that holds their shared prefix. Every arm gets the same treatment: a
    // request that names no key is given its run's, and one that names its own keeps it.
    const ownKey = z.object({ prompt_cache_key: z.string() }).safeParse(converted).data;
    const ownTier = z.object({ service_tier: z.string() }).safeParse(converted).data;
    const body = {
      ...converted,
      prompt_cache_key: ownKey?.prompt_cache_key ?? scope.identity.run,
      ...(scope.serviceTier && !ownTier ? { service_tier: scope.serviceTier } : {}),
    };
    const upstreamText = JSON.stringify(body);
    const effort = effortOf.safeParse(body).data ?? null;
    const serviceTier =
      z.object({ service_tier: z.string() }).safeParse(body).data?.service_tier ?? null;
    if (!check) for (const text of environmentText(body)) scope.summary.environment.add(text);
    const live = !check && scope.live?.active ? scope.live : undefined;
    const admitted = live
      ? await admit(call, null, upstreamText, false, null, LIVE_MODEL)
      : await admit(call, effort, upstreamText, check, serviceTier);
    if (!admitted) return;
    const { model, abort, settle, keep } = admitted;
    const number = call.number;

    let upstream: Response;
    call.timing = { ...call.timing, receivedAtMs: call.started, dispatchedAtMs: Date.now(), check };
    const dispatched = performance.now();
    options.onResponseStage?.("sent");
    try {
      let candidate: Response | undefined;
      if (live) {
        call.timing.transport = "websocket";
        const proposal = await live.propose(upstreamText, abort.signal);
        candidate = proposal.response;
        if (!candidate) {
          call.timing.fallbackReason = proposal.reason;
          settle("ok", 200, proposal.usage);
          if (abort.signal.aborted) return;
          return forwardCodex(
            { ...call, number: ++sequence, started: Date.now(), timing: undefined },
            text,
            check,
            request,
          );
        }
      }
      const socketResponse =
        candidate ??
        (!check && scope.agentSocket
          ? await scope.agentSocket(upstreamText, abort.signal, (timing) =>
              Object.assign(call.timing!, timing),
            )
          : undefined);
      call.timing.transport = socketResponse ? "websocket" : "http";
      upstream =
        socketResponse ??
        (await fetch(`${options.upstream}/responses`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${credential.access}`,
            "chatgpt-account-id": credential.accountId,
            originator: "quiet-benchmark",
            "OpenAI-Beta": "responses=experimental",
            accept: "text/event-stream",
            "content-type": "application/json",
            ...(typeof request.headers["session-id"] === "string"
              ? { "session-id": request.headers["session-id"] }
              : {}),
          },
          body: upstreamText,
          signal: abort.signal,
        }));
    } catch (error) {
      settle("stream-error", 502, undefined, String(error));
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "application/json" });
        response.end(errorBody("upstream_unreachable", `The Codex backend: ${String(error)}`));
      }
      return;
    }
    if (!upstream.ok || !upstream.body) {
      const failure = await upstream.text();
      if (upstream.status === 401 || upstream.status === 403) upstreamAuthFailed = true;
      if (upstream.status === 429 && QUOTA_SPENT.test(failure))
        quotaSpent ??= failure.slice(0, 300);
      writeFileSync(join(model, `${number}-response.txt`), failure, { mode: 0o600 });
      settle("upstream-error", upstream.status, undefined, failure.slice(0, 2_000));
      response.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
      });
      response.end(failure);
      return;
    }

    options.onResponseStage?.("headers");
    const stream = new ResponseStream();
    const splitter = new SseSplitter();
    const raw: Buffer[] = [];
    if (clientStreams)
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
    const forward = (payloads: string[]) => {
      for (const data of payloads) {
        const event = stream.accept(data, (type, delta) => {
          if (
            call.timing &&
            call.timing.firstDeltaMs === undefined &&
            delta &&
            (type === "response.output_text.delta" ||
              type === "response.function_call_arguments.delta")
          )
            call.timing.firstDeltaMs = performance.now() - dispatched;
        });
        if (route === "responses" && clientStreams && event !== undefined)
          response.write(sseFrame(event));
      }
    };
    let failure: unknown;
    try {
      for await (const chunk of upstream.body) {
        raw.push(Buffer.from(chunk));
        if (route === "codex") response.write(chunk);
        forward(splitter.push(chunk));
      }
      forward(splitter.end());
    } catch (error) {
      failure = error;
    }
    writeFileSync(join(model, `${number}-response.sse`), Buffer.concat(raw), { mode: 0o600 });
    // pi-ai closes its connection as soon as it has the terminal event, before the backend ends
    // the stream; the reply it read was complete, so its close is no failure.
    const leftWithReply = failure !== undefined && abort.signal.aborted && stream.finished;
    if (failure !== undefined && !leftWithReply) {
      settle("stream-error", 502, stream.usage, String(failure));
      response.destroy();
      return;
    }
    keep(toolCallsOf(stream));
    if (clientStreams || leftWithReply) {
      settle(stream.usage ? "ok" : "stream-error", 200, stream.usage);
      response.end();
      return;
    }
    let completed: unknown;
    try {
      completed = stream.completed();
    } catch (error) {
      settle("stream-error", 502, stream.usage, String(error));
      response.writeHead(502, { "content-type": "application/json" });
      response.end(errorBody("upstream_incomplete", String(error)));
      return;
    }
    settle("ok", 200, stream.usage);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(completed));
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      console.error(`Benchmark proxy: ${String(error)}`);
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(errorBody("proxy_error", String(error)));
      } else response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    /** True once a request was refused for the cap; the runner starts no further runs. */
    get capReached() {
      return capReached;
    },
    /** True once the backend refused the access token; every later call would fail too. */
    /** What the provider said when it refused for a spent usage allowance, if it has. */
    get quotaSpent() {
      return quotaSpent;
    },
    get upstreamAuthFailed() {
      return upstreamAuthFailed;
    },
    /** Opens a run's scope: its token, its endpoints and where its model trace goes. */
    open(
      identity: RunIdentity,
      traceDirectory: string,
      scopeOptions: ScopeOptions = {},
    ): ProxyScope {
      const token = scopeToken(identity.run);
      const model = scopeOptions.model ?? options.model;
      const scope: Scope = {
        identity,
        traceDirectory,
        model,
        price: model === options.model ? defaultPrice : listedPrice(model),
        agentSocket: scopeOptions.agentSocket,
        live: scopeOptions.live,
        ...(scopeOptions.beforeForward ? { beforeForward: scopeOptions.beforeForward } : {}),
        ...(scopeOptions.serviceTier ? { serviceTier: scopeOptions.serviceTier } : {}),
        summary: {
          calls: 0,
          usd: 0,
          unmeteredCalls: 0,
          unmeteredUsd: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          efforts: new Set(),
          refusedForCap: false,
          upstreamErrors: [],
          environment: new Set(),
          actions: [],
        },
      };
      scopes.set(token, scope);
      return {
        token,
        responsesUrl: `${origin}/v1`,
        codexBaseUrl: `${origin}/backend-api`,
        chatUrl: `${origin}/v1`,
        close() {
          scopes.delete(token);
          return {
            ...scope.summary,
            efforts: [...scope.summary.efforts],
            environment: [...scope.summary.environment],
          };
        },
      };
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

export type Proxy = Awaited<ReturnType<typeof startProxy>>;

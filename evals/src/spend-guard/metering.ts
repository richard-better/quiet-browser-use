import { paidRunFailure } from "./failure";
import { zstdDecompressSync } from "node:zlib";
import { z } from "zod";
import { type Reservation, SpendCapReached, type SpendMeter } from "./meter";
import {
  classifyPaidRequest,
  classifyPaidSocket,
  outputLimitOf,
  reportedUsageOf,
  socketCompletionOf,
  socketRequestModel,
} from "./paid-requests";
import { maxOutputTokensOf, priceOf, type TokenUsage } from "./prices";

/** A request meter can be backed by a shared authority instead of a process-local total. */
export type RequestMeter = Pick<SpendMeter, "reserve" | "tryReserve" | "settle" | "release">;
export interface MeteringContext {
  readonly meter: RequestMeter;
  /** Validate the final transport and return its conservative bound, including unknown routes. */
  validate(
    url: URL,
    method: string,
    paid: { provider: string; model: string } | undefined,
    body?: string,
  ): TokenUsage | undefined;
}
export interface MeteringPolicy {
  /** Capture immutable invocation ownership before reading bodies or waiting for allowance. */
  capture(): MeteringContext;
  failed(error: Error): void;
}

const UNKNOWN_BODY_INPUT_TOKENS = 20_000;
/** Output assumed for a request the provider refused, which bills little or nothing. */
const REFUSED_OUTPUT_TOKENS = 2_000;

/**
 * The legacy in-process estimate: request bytes and the requested output allowance. Enforced
 * producer policies replace this estimate with the selected SDK model's conservative maxima.
 * Request bytes alone do not bound multimodal token usage.
 */
function callBound(model: string, bodyBytes: number | undefined, outputLimit?: number) {
  const free = priceOf(model)?.outputUsdPerMillion === 0;
  return {
    inputTokens: bodyBytes === undefined ? UNKNOWN_BODY_INPUT_TOKENS : Math.ceil(bodyBytes / 3),
    outputTokens: free ? 0 : Math.min(outputLimit ?? Infinity, maxOutputTokensOf(model)),
  };
}

/** What a refused request counts at: its input and a small allowance of output. */
function refusedUsage(bound: TokenUsage): TokenUsage {
  return { ...bound, outputTokens: Math.min(bound.outputTokens, REFUSED_OUTPUT_TOKENS) };
}

type RequestText = { text: string | undefined; bytes: number | undefined };

/**
 * A request's body as text, decoded when it is zstd-compressed, as Codex's SSE fallback sends
 * it: the model it names and its size are in the JSON, not the compressed bytes.
 */
async function requestText(
  input: Request | string | URL,
  init: RequestInit | undefined,
  headers: Headers,
): Promise<RequestText> {
  const body = init?.body ?? (input instanceof Request ? input.clone().body : undefined);
  if (body === undefined || body === null) return { text: undefined, bytes: 0 };
  let raw: Buffer;
  if (body instanceof ReadableStream) {
    if (!(input instanceof Request) || init?.body) return { text: undefined, bytes: undefined };
    raw = Buffer.from(await input.clone().arrayBuffer());
  } else raw = Buffer.from(await new Response(body).arrayBuffer());
  if (headers.get("content-encoding")?.trim().toLowerCase() === "zstd") {
    try {
      raw = zstdDecompressSync(raw);
    } catch {
      return { text: undefined, bytes: raw.byteLength };
    }
  }
  return { text: raw.toString("utf8"), bytes: raw.byteLength };
}

function requestUrl(input: Request | string | URL): URL {
  if (input instanceof URL) return input;
  if (input instanceof Request) return new URL(input.url);
  return new URL(input);
}

type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

/**
 * `fetch` that meters every request to a known paid host against `meter` and passes everything
 * else through. A paid call waits while calls in flight hold the rest of the cap; one that could
 * cross the cap is never sent: `onCapReached` runs, and the call fails with `SpendCapReached` if
 * `onCapReached` returns.
 */
function meteredFetch(
  base: Fetch,
  meter: RequestMeter,
  onCapReached: (error: SpendCapReached) => void,
  policy?: MeteringPolicy,
): Fetch {
  return async (input, init) => {
    const context = policy?.capture();
    const requestMeter = context?.meter ?? meter;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
    const url = requestUrl(input);
    if (method.toUpperCase() !== "POST") {
      context?.validate(url, method, undefined);
      return base(input, init);
    }
    const body = await requestText(input, init, headers);
    const paid = classifyPaidRequest(url, method, headers, body.text);
    const strictBound = context?.validate(url, method, paid, body.text);
    if (!paid) return base(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let reservation: Reservation | undefined;
    try {
      reservation = await requestMeter.reserve(
        paid.model,
        strictBound ?? callBound(paid.model, body.bytes, outputLimitOf(body.text)),
        signal ?? undefined,
      );
    } catch (error) {
      if (!(error instanceof SpendCapReached)) throw error;
      onCapReached(error);
      throw error;
    }
    // A request aborted before it is sent is never billed.
    if (!reservation || signal?.aborted) {
      if (reservation) requestMeter.release(reservation);
      throw signal?.reason;
    }
    try {
      context?.validate(url, method, paid, body.text);
    } catch (error) {
      requestMeter.release(reservation);
      throw error;
    }
    let response: Response;
    try {
      response = await base(input, context ? { ...init, redirect: "error" } : init);
    } catch (error) {
      // The request may still have been billed, so it counts at its bound.
      requestMeter.settle(reservation);
      throw error;
    }
    if (!response.ok) {
      requestMeter.settle(
        reservation,
        undefined,
        context ? reservation.bound : refusedUsage(reservation.bound),
      );
      return response;
    }
    if (!response.body) {
      requestMeter.settle(reservation);
      return response;
    }
    const [forCaller, forMeter] = response.body.tee();
    void new Response(forMeter)
      .text()
      .then(
        (text) => requestMeter.settle(reservation, reportedUsageOf(text, context !== undefined)),
        () => requestMeter.settle(reservation),
      )
      .catch((error) => {
        if (policy) policy.failed(paidRunFailure(error));
        else throw error;
      });
    return new Response(forCaller, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

type SocketData = string | ArrayBufferLike | Blob | ArrayBufferView;
type Socket = {
  send(data: SocketData): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
};
// A mixin's base class has to accept any constructor arguments (TypeScript's mixin rule).
type SocketClass = new (...args: any[]) => Socket;

const messageData = z.object({ data: z.string() });

/**
 * A WebSocket class that meters the Responses requests sent over sockets to paid hosts: each
 * `response.create` is reserved against the cap before it is sent, and settled from the usage its
 * completion event reports. A request that has to wait for calls in flight holds back the
 * socket's later messages until it is sent, keeping their order. Codex's transport opens these
 * sockets instead of using `fetch`.
 */
function meteredWebSocket<Base extends SocketClass>(
  base: Base,
  meter: RequestMeter,
  onCapReached: (error: SpendCapReached) => void,
  policy?: MeteringPolicy,
): Base {
  return class MeteredWebSocket extends base {
    readonly #paid: boolean;
    readonly #pending: { reservation: Reservation; meter: RequestMeter }[] = [];
    readonly #url: URL | undefined;
    /** Messages held back behind a request waiting for its reservation, or undefined. */
    #held: { data: SocketData; context: MeteringContext | undefined }[] | undefined;
    readonly #closing = new AbortController();

    // A mixin constructor has to take its base's arguments as they come.
    constructor(...args: any[]) {
      const parsed = z.union([z.string(), z.instanceof(URL)]).safeParse(args[0]);
      if (policy && !parsed.success) throw new SpendCapReached("Unsupported model socket URL.");
      const url = parsed.success ? new URL(parsed.data) : undefined;
      // Validate before the native constructor can connect or send authentication headers.
      if (url) policy?.capture().validate(url, "CONNECT", undefined);
      super(...args);
      this.#url = url;
      this.#paid = url !== undefined && classifyPaidSocket(url) !== undefined;
      if (!this.#paid) return;
      this.addEventListener("message", (event) => {
        const message = messageData.safeParse(event);
        if (!message.success) return;
        const completion = socketCompletionOf(message.data.data, policy !== undefined);
        const call = completion.done ? this.#pending.shift() : undefined;
        if (call && completion.done) {
          try {
            call.meter.settle(call.reservation, completion.usage);
          } catch (error) {
            if (policy) policy.failed(paidRunFailure(error));
            else throw error;
          }
        }
      });
      this.addEventListener("close", () => {
        this.#closing.abort();
        for (const call of this.#pending.splice(0)) {
          try {
            call.meter.settle(call.reservation);
          } catch (error) {
            if (policy) policy.failed(paidRunFailure(error));
            else throw error;
          }
        }
      });
    }

    override send(data: SocketData) {
      this.#send(data, policy?.capture());
    }

    #send(data: SocketData, context: MeteringContext | undefined) {
      const requestMeter = context?.meter ?? meter;
      if (this.#held) {
        this.#held.push({ data, context });
        return;
      }
      const text = z.string().safeParse(data);
      const model = this.#paid && text.success ? socketRequestModel(text.data) : undefined;
      const strictBound =
        this.#url &&
        context?.validate(
          this.#url,
          "SEND",
          model ? { provider: classifyPaidSocket(this.#url)!, model } : undefined,
          text.success ? text.data : undefined,
        );
      if (!model || !text.success) {
        super.send(data);
        return;
      }
      const bound =
        strictBound || callBound(model, Buffer.byteLength(text.data), outputLimitOf(text.data));
      let reservation: Reservation | undefined;
      try {
        reservation = requestMeter.tryReserve(model, bound);
      } catch (error) {
        if (error instanceof SpendCapReached) onCapReached(error);
        throw error;
      }
      if (reservation) {
        try {
          if (this.#url)
            context?.validate(
              this.#url,
              "SEND",
              { provider: classifyPaidSocket(this.#url)!, model },
              text.data,
            );
        } catch (error) {
          requestMeter.release(reservation);
          throw error;
        }
        this.#pending.push({ reservation, meter: requestMeter });
        super.send(data);
        return;
      }
      const held: { data: SocketData; context: MeteringContext | undefined }[] = [];
      this.#held = held;
      void requestMeter
        .reserve(model, bound, this.#closing.signal)
        .then(
          (admitted) => {
            this.#held = undefined;
            if (!admitted) return;
            if (this.#closing.signal.aborted) {
              requestMeter.release(admitted);
              return;
            }
            try {
              if (this.#url)
                context?.validate(
                  this.#url,
                  "SEND",
                  { provider: classifyPaidSocket(this.#url)!, model },
                  text.data,
                );
            } catch (error) {
              requestMeter.release(admitted);
              throw error;
            }
            this.#pending.push({ reservation: admitted, meter: requestMeter });
            super.send(data);
            for (const message of held) this.#send(message.data, message.context);
          },
          // The meter refuses a reservation only with `SpendCapReached`.
          (error: SpendCapReached) => {
            this.#held = undefined;
            onCapReached(error);
          },
        )
        .catch((error) => {
          if (policy) policy.failed(paidRunFailure(error));
          else throw error;
        });
    }
  };
}

/** Routes the process's paid traffic, over `fetch` and WebSockets, through `meter`. */
export function install(
  meter: RequestMeter,
  onCapReached: (error: SpendCapReached) => void,
  policy?: MeteringPolicy,
) {
  const base = globalThis.fetch;
  // Keeps the properties Bun's fetch carries, such as `preconnect`, on the replacement.
  globalThis.fetch = Object.assign(meteredFetch(base, meter, onCapReached, policy), base);
  globalThis.WebSocket = meteredWebSocket(globalThis.WebSocket, meter, onCapReached, policy);
}

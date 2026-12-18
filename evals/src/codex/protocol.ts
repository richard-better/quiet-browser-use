/**
 * The Codex backend's dialect of the OpenAI Responses API, from the server side of a proxy.
 *
 * The Codex backend (`chatgpt.com/backend-api/codex`) speaks the Responses API with four
 * differences, the ones pi-ai's `openai-codex-responses` handles on the client: it wants the
 * account id and an `originator` header, it requires `instructions`, `store: false` and a
 * streamed response, and it rejects some ordinary request fields. A client written for api.openai.com gets the Responses API it expects
 * from `toCodexRequest` and `ResponseStream`; a Codex client's body passes through unchanged.
 */
import { z } from "zod";

export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

/**
 * The stored `codex-oauth` credential. Only the access token and the account id are used; a
 * refresh token, if the JSON carries one, is never read, so a run cannot rotate the owner's
 * sign-in. `expires` is milliseconds since the epoch, as pi stores it.
 */
export const codexCredential = z.object({
  access: z.string().min(1),
  accountId: z.string().min(1),
  expires: z.number().optional(),
});
export type CodexCredential = z.infer<typeof codexCredential>;

/** Fields the Codex backend refuses that api.openai.com clients send (`codex.ts`). */
const REJECTED_FIELDS = ["max_output_tokens", "temperature", "top_p"] as const;

const json = z.json();
const inputItem = z
  .object({ role: z.string().optional(), content: json.optional() })
  .catchall(json);
export const responsesRequest = z
  .object({
    model: z.string(),
    input: z.union([z.string(), z.array(inputItem)]).default([]),
    instructions: z.string().nullish(),
    include: z.array(z.string()).nullish(),
    stream: z.boolean().nullish(),
  })
  .catchall(json);
export type ResponsesRequest = z.infer<typeof responsesRequest>;

/** A system message's content: plain text, or text parts joined by newlines. */
const systemContent = z.union([
  z.string(),
  z
    .array(z.object({ text: z.string() }).catchall(json))
    .transform((parts) => parts.map((part) => part.text).join("\n")),
]);

/**
 * The Codex body for a request written for api.openai.com: leading system and developer messages
 * move into `instructions`, beside any the request already had, and the refused fields go.
 */
export function toCodexRequest(body: ResponsesRequest) {
  const input =
    typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  const leading = input.findIndex((item) => item.role !== "system" && item.role !== "developer");
  const system = input.slice(0, leading === -1 ? input.length : leading);
  const instructions = [
    body.instructions ?? "",
    ...system.map((item) => systemContent.parse(item.content)),
  ]
    .filter(Boolean)
    .join("\n\n");
  const rest = Object.fromEntries(
    Object.entries(body).filter(([key]) => !(REJECTED_FIELDS as readonly string[]).includes(key)),
  );
  return {
    ...rest,
    input: input.slice(system.length),
    instructions: instructions || "You are a helpful assistant.",
    store: false,
    stream: true,
    include: [...new Set([...(body.include ?? []), "reasoning.encrypted_content"])],
  };
}

/** One server-sent event of a streamed Responses reply. */
export const responseEvent = z
  .object({
    type: z.string(),
    response: z.record(z.string(), json).optional(),
    item: json.optional(),
    output_index: z.number().optional(),
  })
  .catchall(json);
export type ResponseEvent = z.infer<typeof responseEvent>;

/** Splits an event stream into its `data:` payloads as its bytes arrive. */
export class SseSplitter {
  readonly #decoder = new TextDecoder();
  #buffer = "";

  push(chunk: Uint8Array): string[] {
    this.#buffer += this.#decoder.decode(chunk, { stream: true }).replaceAll("\r\n", "\n");
    return this.#frames();
  }

  /** The payloads left when the stream ends; EOF ends a last frame without its blank line. */
  end(): string[] {
    this.#buffer += this.#decoder.decode();
    if (this.#buffer.trim()) this.#buffer += "\n\n";
    return this.#frames();
  }

  #frames() {
    const found: string[] = [];
    let boundary = this.#buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = this.#buffer.slice(0, boundary);
      this.#buffer = this.#buffer.slice(boundary + 2);
      boundary = this.#buffer.indexOf("\n\n");
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (data && data !== "[DONE]") found.push(data);
    }
    return found;
  }
}

/** Events a Codex stream carries that are not part of the Responses API. */
function isCodexSideband(type: string) {
  return (
    type === "response.metadata" || type.startsWith("codex.") || type.startsWith("responsesapi.")
  );
}

const TERMINAL = new Set(["response.completed", "response.incomplete", "response.done"]);

/** Token usage as the Responses API reports it on its terminal event. */
const reportedUsage = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  output_tokens_details: z.object({ audio_tokens: z.number().optional() }).nullish(),
  input_tokens_details: z.object({ cached_tokens: z.number().optional() }).nullish(),
});
export type Usage = {
  audioOutputTokens?: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

/**
 * Follows one Codex reply: what it billed, its final response, and the events an api.openai.com
 * client should see. That client gets no Codex sideband events, and a terminal event whose
 * `output` is empty (codex.ts saw the backend send one) carries the finished items instead.
 */
export class ResponseStream {
  readonly #items: { index: number; item: unknown }[] = [];
  #completed: unknown;
  #usage: Usage | undefined;
  #failure: ResponseEvent | undefined;

  /** Takes one event's data; returns the data to forward to a Responses client, if any. */
  accept(data: string, onDelta?: (type: string, delta: string) => void): string | undefined {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return data;
    }
    const parsed = responseEvent.safeParse(value);
    if (!parsed.success) return data;
    const event = parsed.data;
    if (typeof event.delta === "string") onDelta?.(event.type, event.delta);
    if (event.type === "response.output_item.done")
      this.#items.push({ index: event.output_index ?? this.#items.length, item: event.item });
    if (event.type === "response.failed" || event.type === "error") this.#failure = event;
    if (isCodexSideband(event.type)) return undefined;
    if (!TERMINAL.has(event.type) || !event.response) return data;
    const usage = reportedUsage.safeParse(event.response.usage);
    if (usage.success)
      this.#usage = {
        inputTokens: usage.data.input_tokens,
        cachedInputTokens: usage.data.input_tokens_details?.cached_tokens ?? 0,
        outputTokens: usage.data.output_tokens,
        ...(usage.data.output_tokens_details?.audio_tokens
          ? { audioOutputTokens: usage.data.output_tokens_details.audio_tokens }
          : {}),
      };
    const output = z.array(json).safeParse(event.response.output);
    const response =
      output.success && output.data.length
        ? event.response
        : {
            ...event.response,
            output: this.#items.toSorted((a, b) => a.index - b.index).map((entry) => entry.item),
          };
    this.#completed = response;
    return JSON.stringify({ ...event, response });
  }

  /** True once the reply's terminal event arrived: the reply is complete. */
  get finished() {
    return this.#completed !== undefined;
  }

  /** What the reply billed, when its terminal event said. */
  get usage() {
    return this.#usage;
  }

  /** The finished response, as a non-streamed Responses API body. */
  completed() {
    if (this.#completed === undefined)
      throw new Error(
        `The Codex stream ended without a response: ${JSON.stringify(this.#failure ?? null)}`,
      );
    return this.#completed;
  }
}

/** One server-sent event, as api.openai.com frames it. */
export function sseFrame(data: string) {
  let type: string | undefined;
  try {
    type = z.object({ type: z.string() }).safeParse(JSON.parse(data)).data?.type;
  } catch {
    type = undefined;
  }
  return `${type ? `event: ${type}\n` : ""}data: ${data}\n\n`;
}

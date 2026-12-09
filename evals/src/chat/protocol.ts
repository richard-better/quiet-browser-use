/**
 * The Chat Completions dialect, as OpenCode Go serves it for GLM-5.3-Flash and the other open
 * models (`https://opencode.ai/inference/go/openai/v1`). The proxy forwards these requests
 * unchanged apart from the credential and the session header, so this module only reads them: the
 * model and effort a request asks for, the text the environment put in front of the model, and,
 * from the reply, what it billed and which tools it called.
 */
import { z } from "zod";
import { SseSplitter } from "../codex/protocol";
import { priceOf } from "../spend-guard";

/** OpenCode Go's OpenAI-compatible base URL. */
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";

/**
 * OpenCode Go refuses a request without this header (`MissingSessionID`); it routes a session's
 * requests together, so one value per conversation keeps them on one cache.
 */
export const SESSION_HEADER = "x-opencode-session";

/**
 * How a model's backend is spoken to: OpenCode's models over Chat Completions, OpenAI's over the
 * Responses API (the Codex backend).
 */
export function dialectOf(model: string): "chat" | "responses" {
  return priceOf(model)?.provider === "opencode" ? "chat" : "responses";
}

/** The reasoning efforts each dialect's models take: GLM's are `low`, `high` and `max`. */
export const CHAT_EFFORTS = ["low", "high", "max"] as const;
/** `off` asks for no reasoning, which pi sends as `reasoning.effort: "none"` where a model has it. */
export const RESPONSES_EFFORTS = ["off", "low", "medium", "high", "xhigh"] as const;

const json = z.json();

export const chatRequest = z
  .object({
    model: z.string(),
    messages: z.array(z.object({ role: z.string() }).catchall(json)),
    stream: z.boolean().nullish(),
    reasoning_effort: z.string().nullish(),
  })
  .catchall(json);
export type ChatRequest = z.infer<typeof chatRequest>;

export type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };

/** Usage as a Chat Completions reply reports it; `prompt_tokens` includes the cached ones. */
const reportedUsage = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  prompt_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
});

function usageOf(value: unknown): Usage | undefined {
  const usage = reportedUsage.safeParse(value).data;
  if (!usage) return undefined;
  return {
    inputTokens: usage.prompt_tokens,
    cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    outputTokens: usage.completion_tokens,
  };
}

const textPart = z.object({ type: z.literal("text"), text: z.string() }).loose();

function texts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const text = textPart.safeParse(part).data;
    return text ? [text.text] : [];
  });
}

/**
 * The environment's text in one request: tool results and system, developer and user messages.
 * The model's own messages are left out, as `environmentText` does for the Responses dialect.
 */
export function chatEnvironmentText(body: ChatRequest): string[] {
  return body.messages.flatMap((message) =>
    message.role === "assistant" ? [] : texts(message.content),
  );
}

const toolCall = z
  .object({
    index: z.number().optional(),
    function: z
      .object({ name: z.string().nullish(), arguments: z.string().nullish() })
      .loose()
      .optional(),
  })
  .loose();
const choice = z
  .object({
    message: z
      .object({ tool_calls: z.array(toolCall).nullish() })
      .loose()
      .optional(),
    delta: z
      .object({ tool_calls: z.array(toolCall).nullish() })
      .loose()
      .optional(),
  })
  .loose();
const chunk = z.object({ choices: z.array(choice).nullish(), usage: json.optional() }).loose();
const errorBody = z.object({ error: json }).loose();

/**
 * Follows one Chat Completions reply, streamed or not: what it billed and the tool calls it made.
 * A stream's tool calls arrive in pieces keyed by `index`; their names and arguments are joined.
 */
export class ChatReply {
  readonly #splitter = new SseSplitter();
  readonly #calls = new Map<number, { name: string; arguments: string }>();
  #usage: Usage | undefined;
  #error: unknown;
  #chunks = 0;

  /** Takes a streamed reply's bytes. */
  push(bytes: Uint8Array) {
    for (const data of this.#splitter.push(bytes)) this.#accept(data);
  }

  /** Ends a streamed reply. */
  end() {
    for (const data of this.#splitter.end()) this.#accept(data);
  }

  /** Takes a whole, non-streamed reply. */
  whole(text: string) {
    this.#accept(text);
  }

  #accept(data: string) {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    const error = errorBody.safeParse(value).data;
    if (error) this.#error = error.error;
    const parsed = chunk.safeParse(value).data;
    if (!parsed) return;
    this.#chunks += 1;
    this.#usage = usageOf(parsed.usage) ?? this.#usage;
    for (const entry of parsed.choices ?? []) {
      const calls = entry.message?.tool_calls ?? entry.delta?.tool_calls ?? [];
      calls.forEach((call, position) => {
        const index = call.index ?? position;
        const known = this.#calls.get(index) ?? { name: "", arguments: "" };
        known.name += call.function?.name ?? "";
        known.arguments += call.function?.arguments ?? "";
        this.#calls.set(index, known);
      });
    }
  }

  /** What the reply billed, when it said. */
  get usage() {
    return this.#usage;
  }

  /** The error the reply carried in place of an answer, if any. */
  get error() {
    return this.#error;
  }

  /** True once any chunk of a reply arrived. */
  get answered() {
    return this.#chunks > 0;
  }

  /** The tool calls the reply made, each as its name and its arguments as sent. */
  toolCalls(): string[] {
    return [...this.#calls.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([, call]) => `${call.name} ${call.arguments}`);
  }
}

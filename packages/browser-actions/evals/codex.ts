/**
 * An AI SDK model for OpenAI models reached through a ChatGPT (Codex) sign-in instead of an API
 * key. The Codex backend speaks the Responses API with four differences, all handled here, the
 * same way pi-ai's `openai-codex-responses` does: it lives at `chatgpt.com/backend-api/codex`,
 * it wants the account id and an `originator` header, it requires `instructions`, `store: false`
 * and a streamed response, and it rejects some ordinary request fields.
 *
 * The AI SDK's non-streaming path reads one JSON body, so the fetch below reads the stream to its
 * `response.completed` event and hands the SDK that event's response object.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { z } from "zod";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

/** The stored `codex-oauth` credential; only the access token and the account id are used. */
export const codexCredential = z.object({
  access: z.string().min(1),
  accountId: z.string().min(1),
});

const inputItem = z
  .object({ role: z.string().optional(), content: z.json().optional() })
  .catchall(z.json());

/** A Responses API request body as the AI SDK sends it. */
const responsesRequest = z.object({ input: z.array(inputItem).default([]) }).catchall(z.json());

/** A system message's content: plain text, or text parts joined by newlines. */
const systemContent = z.union([
  z.string(),
  z
    .array(z.object({ text: z.string() }).catchall(z.json()))
    .transform((parts) => parts.map((part) => part.text).join("\n")),
]);

/** The Codex backend requires `instructions`, so leading system messages move there. */
function codexBody(body: z.infer<typeof responsesRequest>) {
  const { input } = body;
  const leading = input.findIndex((item) => item.role !== "system" && item.role !== "developer");
  const system = input.slice(0, leading === -1 ? input.length : leading);
  const text = system.map((item) => systemContent.parse(item.content)).join("\n\n");
  const {
    max_output_tokens: _maxOutputTokens,
    temperature: _temperature,
    top_p: _topP,
    ...rest
  } = body;
  return {
    ...rest,
    input: input.slice(system.length),
    instructions: text || "You are a helpful assistant.",
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
  };
}

/** One server-sent event of a streamed Responses API reply. */
const responseEvent = z
  .object({
    type: z.string(),
    response: z.record(z.string(), z.json()).optional(),
    item: z.json().optional(),
    output_index: z.number().optional(),
  })
  .catchall(z.json());

type ResponseEvent = z.infer<typeof responseEvent>;

/**
 * Reads a Responses event stream to its end and returns the final response object. The Codex
 * backend's `response.completed` carries an empty `output`, so the finished items are collected
 * from `response.output_item.done` events and put back in order.
 */
async function completedResponse(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  let completed: ResponseEvent["response"];
  const items: { index: number; item: ResponseEvent["item"] }[] = [];
  let failure: ResponseEvent | undefined;
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      const data = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      const parsed = responseEvent.safeParse(JSON.parse(data));
      if (!parsed.success) continue;
      if (parsed.data.type === "response.output_item.done")
        items.push({ index: parsed.data.output_index ?? items.length, item: parsed.data.item });
      if (parsed.data.type === "response.completed") completed = parsed.data.response;
      if (parsed.data.type === "response.failed" || parsed.data.type === "error")
        failure = parsed.data;
    }
  }
  if (completed === undefined)
    throw new Error(`The Codex stream ended without a response: ${JSON.stringify(failure)}`);
  const output = z.array(z.json()).safeParse(completed.output);
  if (output.success && output.data.length) return completed;
  return {
    ...completed,
    output: items.toSorted((a, b) => a.index - b.index).map((entry) => entry.item),
  };
}

/** Rewrites the request for the Codex backend and turns its stream back into one JSON body. */
async function codexFetch(url: Parameters<typeof fetch>[0], init?: RequestInit) {
  const body = responsesRequest.parse(JSON.parse(String(init?.body)));
  const response = await fetch(url, {
    ...init,
    headers: { ...Object.fromEntries(new Headers(init?.headers)), accept: "text/event-stream" },
    body: JSON.stringify(codexBody(body)),
  });
  if (!response.ok || !response.body) return response;
  return new Response(JSON.stringify(await completedResponse(response.body)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export function codexModel(credential: z.infer<typeof codexCredential>, id: string): LanguageModel {
  const provider = createOpenAI({
    baseURL: CODEX_BASE_URL,
    apiKey: credential.access,
    headers: {
      "chatgpt-account-id": credential.accountId,
      originator: "quiet-browser-evaluation",
      "OpenAI-Beta": "responses=experimental",
    },
    // SAFETY: codexFetch has fetch's call signature; Bun's `fetch` type only adds `preconnect`,
    // which the AI SDK never calls on a replacement fetch.
    fetch: codexFetch as typeof fetch,
  });
  // The SDK must not send references to stored items: the Codex backend stores nothing.
  return wrapLanguageModel({
    model: provider.responses(id),
    middleware: {
      specificationVersion: "v4",
      async transformParams({ params }) {
        return {
          ...params,
          providerOptions: {
            ...params.providerOptions,
            openai: { ...params.providerOptions?.openai, store: false },
          },
        };
      },
    },
  });
}

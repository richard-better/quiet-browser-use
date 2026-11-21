/**
 * A Codex backend on loopback, for proving the harness without a paid call. It enforces what the
 * real backend is known to enforce (pi-ai 0.85.1's `openai-codex-responses`): the access token and
 * account id, `instructions`, `store: false`, a streamed reply, no `max_output_tokens`,
 * `temperature` or `top_p`, nothing that refers to a stored item, and only reasoning it issued
 * itself coming back encrypted.
 *
 * Its replies copy the event envelopes of a real Codex SSE capture
 * (`fixtures/codex-recorded-responses.json`): the same event types in the same order, the same
 * fields on each, the moderation sideband event and the usage block. What the model says comes from
 * a scripted policy (`policy.ts`).
 *
 * It also serves OpenCode Go's Chat Completions route, `POST /v1/chat/completions`, for the
 * open models: the key, the session header OpenCode requires, and tool results whose images
 * arrive as image parts rather than as JSON text, which a client sends unless told otherwise.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { FakeTurn, Policy, RequestView } from "./policy";

const json = z.json();
const recorded = z
  .object({
    recordings: z.array(
      z.object({
        transport: z.string(),
        events: z.array(z.object({ type: z.string() }).catchall(json)),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(new URL("./fixtures/codex-recorded-responses.json", import.meta.url), "utf8"),
    ),
  );
/** The recorded SSE reply, the template for every envelope below. */
export const RECORDED_SSE_EVENTS = recorded.recordings.find(
  (recording) => recording.transport === "sse",
)!.events;
const responseTemplate = z
  .record(z.string(), json)
  .parse(RECORDED_SSE_EVENTS.find((event) => event.type === "response.created")!.response);
const metadataTemplate = RECORDED_SSE_EVENTS.find((event) => event.type === "response.metadata")!;
const usageTemplate = z
  .record(z.string(), json)
  .parse(
    z
      .record(z.string(), json)
      .parse(RECORDED_SSE_EVENTS.find((event) => event.type === "response.completed")!.response)
      .usage,
  );

/** Models the fake serves: the benchmark's and the recording's. */
const MODELS = new Set(["gpt-6.1-sol", "gpt-6-luna"]);
const REJECTED_FIELDS = ["max_output_tokens", "temperature", "top_p"];

const item = z.object({ type: z.string().optional(), role: z.string().optional() }).catchall(json);
const codexRequest = z
  .object({
    model: z.string(),
    instructions: z.string().min(1),
    input: z.array(item),
    store: z.literal(false),
    stream: z.literal(true),
    tools: z.array(z.object({ name: z.string().optional() }).catchall(json)).optional(),
    reasoning: z.object({ effort: z.string().nullish() }).catchall(json).nullish(),
  })
  .catchall(json);
export type CodexRequest = z.infer<typeof codexRequest>;

export type RecordedRequest = {
  authorization: string | undefined;
  accountId: string | undefined;
  originator: string | undefined;
  body: CodexRequest;
};

async function readJson(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (value && typeof value === "object" && "text" in value && typeof value.text === "string")
    return value.text;
  return "";
}

/** The identity enum of a tool's JSON Schema parameters. */
const identityOptions = z.object({
  properties: z.object({ identity: z.object({ enum: z.array(z.string()) }) }),
});

const imagePart = z.object({
  type: z.literal("input_image"),
  image_url: z.string().startsWith("data:image/jpeg;base64,"),
});

/** The JPEG images in a tool result's content, base64 encoded. */
function imagesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((part) => {
    const image = imagePart.safeParse(part).data;
    return image ? [image.image_url.slice("data:image/jpeg;base64,".length)] : [];
  });
}

/** What a policy needs from a request: its tools, the task, and the tools' results so far. */
function viewOf(body: CodexRequest): RequestView {
  const user: string[] = [];
  const outputs: string[] = [];
  const images: string[] = [];
  let userImages = 0;
  for (const entry of body.input) {
    if (entry.type === "function_call_output") {
      outputs.push(textOf(entry.output));
      images.push(...imagesOf(entry.output));
    } else if ((entry.type === undefined || entry.type === "message") && entry.role === "user") {
      user.push(textOf(entry.content));
      if (Array.isArray(entry.content))
        userImages += entry.content.filter(
          (part) =>
            z
              .object({ type: z.literal("input_image") })
              .loose()
              .safeParse(part).success,
        ).length;
    }
  }
  const manage = body.tools?.find((tool) => tool.name === "browser_manage");
  return {
    tools: (body.tools ?? []).flatMap((tool) => (tool.name ? [tool.name] : [])),
    identities: identityOptions.safeParse(manage?.parameters).data?.properties.identity.enum ?? [],
    instructions: body.instructions,
    userText: user.join("\n"),
    outputs,
    images,
    userImages,
  };
}

const tokens = (text: string) => Math.ceil(text.length / 4);

/** Models the fake serves over Chat Completions. */
const CHAT_MODELS = new Set(["glm-5.3-flash"]);

const chatMessage = z.object({ role: z.string(), content: json.optional() }).catchall(json);
const chatTool = z
  .object({
    type: z.literal("function"),
    function: z.object({ name: z.string(), parameters: json.optional() }).catchall(json),
  })
  .catchall(json);
const chatRequest = z
  .object({
    model: z.string(),
    messages: z.array(chatMessage).min(1),
    tools: z.array(chatTool).optional(),
    stream: z.boolean().nullish(),
  })
  .catchall(json);
export type ChatRequest = z.infer<typeof chatRequest>;

const chatImagePart = z.object({
  type: z.literal("image_url"),
  image_url: z.object({ url: z.string() }).loose(),
});

/** The JPEG images among a message's content parts, base64 encoded. */
function chatImagesOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const url = chatImagePart.safeParse(part).data?.image_url.url;
    return url?.startsWith("data:image/jpeg;base64,")
      ? [url.slice("data:image/jpeg;base64,".length)]
      : [];
  });
}

/** What a policy needs from a Chat Completions request, as `viewOf` reads a Codex one. */
function chatViewOf(body: ChatRequest): RequestView {
  const system: string[] = [];
  const user: string[] = [];
  const outputs: string[] = [];
  const images: string[] = [];
  let userImages = 0;
  for (const message of body.messages) {
    if (message.role === "system" || message.role === "developer")
      system.push(textOf(message.content));
    else if (message.role === "user") {
      user.push(textOf(message.content));
      if (Array.isArray(message.content))
        userImages += message.content.filter(
          (part) => chatImagePart.safeParse(part).success,
        ).length;
    } else if (message.role === "tool") {
      outputs.push(textOf(message.content));
      images.push(...chatImagesOf(message.content));
    }
  }
  const manage = body.tools?.find((tool) => tool.function.name === "browser_manage");
  return {
    tools: (body.tools ?? []).map((tool) => tool.function.name),
    identities:
      identityOptions.safeParse(manage?.function.parameters).data?.properties.identity.enum ?? [],
    instructions: system.join("\n"),
    userText: user.join("\n"),
    outputs,
    images,
    userImages,
  };
}

export async function startFakeCodex(options: {
  credential: { access: string; accountId: string };
  policy: Policy;
  /**
   * `full`, as the 2026-11-10 capture shows, carries the finished items on `response.completed`;
   * `empty` is the empty `output` codex.ts saw earlier. A client must cope with both.
   */
  completedOutput?: "full" | "empty";
}) {
  const requests: RecordedRequest[] = [];
  const chatRequests: { authorization?: string; session: string; body: ChatRequest }[] = [];
  const secret = randomBytes(32);
  const sign = (id: string) => createHmac("sha256", secret).update(id).digest("base64url");
  const issued = (id: string, content: string) => content === `fake-encrypted:${id}:${sign(id)}`;
  let responses = 0;

  type Checked = { ok: true; body: CodexRequest } | { ok: false; status: number; detail: string };
  const refuse = (status: number, detail: string): Checked => ({ ok: false, status, detail });

  function check(headers: IncomingMessage["headers"], raw: unknown): Checked {
    if (headers.authorization !== `Bearer ${options.credential.access}`)
      return refuse(401, "Could not validate your credentials.");
    if (headers["chatgpt-account-id"] !== options.credential.accountId)
      return refuse(401, "Account id does not match the token.");
    const fields = z.record(z.string(), json).safeParse(raw);
    if (!fields.success) return refuse(400, "Expected a JSON object.");
    for (const field of REJECTED_FIELDS)
      if (field in fields.data) return refuse(400, `Unsupported parameter: ${field}`);
    if (fields.data.previous_response_id != null)
      return refuse(400, "previous_response_id is not supported when store is false.");
    const parsed = codexRequest.safeParse(raw);
    if (!parsed.success) return refuse(400, `Invalid request: ${parsed.error.message}`);
    if (!MODELS.has(parsed.data.model))
      return refuse(400, `The '${parsed.data.model}' model is not supported.`);
    for (const entry of parsed.data.input) {
      if (entry.type === "item_reference")
        return refuse(400, "Items are not persisted when store is false.");
      if (entry.type === "reasoning") {
        const id = z.string().safeParse(entry.id).data ?? "";
        const content = z.string().safeParse(entry.encrypted_content).data ?? "";
        if (!issued(id, content))
          return refuse(400, `invalid_encrypted_content: reasoning item ${id} cannot be verified.`);
      }
    }
    return { ok: true, body: parsed.data };
  }

  type CheckedChat =
    | { ok: true; body: ChatRequest }
    | { ok: false; status: number; detail: string };

  function checkChat(headers: IncomingMessage["headers"], raw: unknown): CheckedChat {
    if (headers.authorization !== `Bearer ${options.credential.access}`)
      return { ok: false, status: 401, detail: "Invalid API key." };
    if (typeof headers["x-opencode-session"] !== "string" || !headers["x-opencode-session"])
      return {
        ok: false,
        status: 400,
        detail: "Request is missing x-opencode-session and cannot be routed efficiently.",
      };
    const parsed = chatRequest.safeParse(raw);
    if (!parsed.success)
      return { ok: false, status: 400, detail: `Invalid request: ${parsed.error.message}` };
    if (!CHAT_MODELS.has(parsed.data.model))
      return { ok: false, status: 400, detail: `Model ${parsed.data.model} is not supported.` };
    for (const message of parsed.data.messages)
      if (
        message.role === "tool" &&
        typeof message.content === "string" &&
        /"mediaType":"image\//u.test(message.content)
      )
        return {
          ok: false,
          status: 400,
          detail:
            "A tool result carries an image as JSON text; send it as an image_url part (supportsMultiPartToolContent).",
        };
    return { ok: true, body: parsed.data };
  }

  /** The Chat Completions reply for one turn: one JSON body, or SSE chunks when streamed. */
  function chatReply(body: ChatRequest, turn: FakeTurn) {
    responses += 1;
    const id = `chatcmpl-fake-${responses}`;
    const created = Math.floor(Date.now() / 1000);
    const callId = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const args = turn.call ? JSON.stringify(turn.call.arguments) : "";
    const message = turn.call
      ? {
          role: "assistant",
          content: null,
          reasoning_content: turn.reasoning ?? "Scripted step.",
          tool_calls: [
            { id: callId, type: "function", function: { name: turn.call.name, arguments: args } },
          ],
        }
      : {
          role: "assistant",
          content: turn.message ?? "",
          reasoning_content: turn.reasoning ?? "Scripted step.",
        };
    const finish = turn.call ? "tool_calls" : "stop";
    const promptTokens = tokens(JSON.stringify(body.messages) + JSON.stringify(body.tools ?? []));
    const completionTokens = tokens(JSON.stringify(message)) + 16;
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 16 },
    };
    const envelope = { id, created, model: body.model };
    if (!body.stream)
      return {
        streamed: false as const,
        body: JSON.stringify({
          ...envelope,
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: finish, message }],
          usage,
        }),
      };
    const chunk = (delta: unknown, finishReason: string | null = null) =>
      `data: ${JSON.stringify({
        ...envelope,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    const frames = [chunk({ role: "assistant", reasoning_content: message.reasoning_content })];
    if (turn.call) {
      const half = Math.ceil(args.length / 2);
      frames.push(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name: turn.call.name, arguments: args.slice(0, half) },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] }),
      );
    } else frames.push(chunk({ content: message.content }));
    frames.push(chunk({}, finish));
    frames.push(
      `data: ${JSON.stringify({ ...envelope, object: "chat.completion.chunk", choices: [], usage })}\n\n`,
      "data: [DONE]\n\n",
    );
    return { streamed: true as const, frames };
  }

  /** The SSE reply for one turn, in the recorded envelope. */
  function reply(body: CodexRequest, turn: FakeTurn) {
    responses += 1;
    const responseId = `resp_fake_${responses}`;
    let sequence = 0;
    const events: Record<string, unknown>[] = [];
    const emit = (event: Record<string, unknown>) =>
      events.push({ type: event.type, sequence_number: sequence++, ...event });
    const response = {
      ...responseTemplate,
      id: responseId,
      created_at: Math.floor(Date.now() / 1000),
      model: body.model,
      instructions: body.instructions,
      tools: body.tools ?? [],
      tool_choice: body.tool_choice ?? "auto",
      parallel_tool_calls: body.parallel_tool_calls ?? true,
      prompt_cache_key: body.prompt_cache_key ?? null,
      reasoning: {
        ...z.record(z.string(), json).parse(responseTemplate.reasoning),
        ...body.reasoning,
      },
    };
    emit({ type: "response.created", response });
    emit({ type: "response.in_progress", response });
    const output: Record<string, unknown>[] = [];
    const reasoningId = `rs_fake_${responses}`;
    const reasoning = {
      id: reasoningId,
      type: "reasoning",
      summary: [{ type: "summary_text", text: turn.reasoning ?? "Scripted step." }],
      encrypted_content: `fake-encrypted:${reasoningId}:${sign(reasoningId)}`,
    };
    emit({
      type: "response.output_item.added",
      output_index: 0,
      item: { ...reasoning, summary: [] },
    });
    emit({ type: "response.output_item.done", output_index: 0, item: reasoning });
    output.push(reasoning);
    const index = 1;
    if (turn.call) {
      const id = `fc_fake_${responses}`;
      const callId = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const args = JSON.stringify(turn.call.arguments);
      const call = { type: "function_call", id, call_id: callId, name: turn.call.name };
      emit({
        type: "response.output_item.added",
        output_index: index,
        item: { ...call, status: "in_progress", arguments: "" },
      });
      for (const delta of [
        args.slice(0, Math.ceil(args.length / 2)),
        args.slice(Math.ceil(args.length / 2)),
      ])
        if (delta)
          emit({
            type: "response.function_call_arguments.delta",
            item_id: id,
            output_index: index,
            delta,
            obfuscation: "fake",
          });
      emit({
        type: "response.function_call_arguments.done",
        item_id: id,
        output_index: index,
        arguments: args,
      });
      const done = { ...call, status: "completed", arguments: args };
      emit({ type: "response.output_item.done", output_index: index, item: done });
      output.push(done);
    } else {
      const text = turn.message ?? "";
      const id = `msg_fake_${responses}`;
      const part = { type: "output_text", text: "", annotations: [], logprobs: [] };
      const message = { type: "message", id, role: "assistant", phase: "final_answer" };
      emit({
        type: "response.output_item.added",
        output_index: index,
        item: { ...message, status: "in_progress", content: [] },
      });
      emit({
        type: "response.content_part.added",
        item_id: id,
        output_index: index,
        content_index: 0,
        part,
      });
      emit({
        type: "response.output_text.delta",
        item_id: id,
        output_index: index,
        content_index: 0,
        delta: text,
        logprobs: [],
        obfuscation: "fake",
      });
      emit({ ...metadataTemplate, type: "response.metadata", response_id: responseId });
      emit({
        type: "response.output_text.done",
        item_id: id,
        output_index: index,
        content_index: 0,
        text,
        logprobs: [],
      });
      emit({
        type: "response.content_part.done",
        item_id: id,
        output_index: index,
        content_index: 0,
        part: { ...part, text },
      });
      const done = { ...message, status: "completed", content: [{ ...part, text }] };
      emit({ type: "response.output_item.done", output_index: index, item: done });
      output.push(done);
    }
    const inputTokens = tokens(
      body.instructions + JSON.stringify(body.input) + JSON.stringify(body.tools ?? []),
    );
    const outputTokens = tokens(JSON.stringify(output)) + 16;
    emit({
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        completed_at: Math.floor(Date.now() / 1000),
        output: options.completedOutput === "empty" ? [] : output,
        usage: {
          ...usageTemplate,
          input_tokens: inputTokens,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: outputTokens,
          output_tokens_details: { reasoning_tokens: 16 },
          total_tokens: inputTokens + outputTokens,
        },
      },
    });
    return events.map(
      (event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
    );
  }

  const policyTurn = (view: RequestView): FakeTurn => {
    try {
      return options.policy(view);
    } catch (error) {
      return { message: `The scripted policy failed: ${String(error)}` };
    }
  };

  async function serveChat(request: IncomingMessage, response: ServerResponse) {
    let raw: unknown;
    try {
      raw = await readJson(request);
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Expected a JSON body." } }));
      return;
    }
    const checked = checkChat(request.headers, raw);
    if (!checked.ok) {
      response.writeHead(checked.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: checked.detail } }));
      return;
    }
    chatRequests.push({
      authorization: request.headers.authorization,
      session: z.string().parse(request.headers["x-opencode-session"]),
      body: checked.body,
    });
    const turn = policyTurn(chatViewOf(checked.body));
    if (turn.delayMs) await Bun.sleep(turn.delayMs);
    const reply = chatReply(checked.body, turn);
    if (!reply.streamed) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(reply.body);
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of reply.frames) response.write(frame);
    response.end();
  }

  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === "POST" && request.url === "/v1/chat/completions") {
        await serveChat(request, response);
        return;
      }
      if (request.method !== "POST" || request.url !== "/backend-api/codex/responses") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: "Not Found" }));
        return;
      }
      let raw: unknown;
      try {
        raw = await readJson(request);
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: "Expected a JSON body." }));
        return;
      }
      const checked = check(request.headers, raw);
      if (!checked.ok) {
        response.writeHead(checked.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: checked.detail }));
        return;
      }
      const body = checked.body;
      requests.push({
        authorization: request.headers.authorization,
        accountId: z.string().optional().parse(request.headers["chatgpt-account-id"]),
        originator: z.string().optional().parse(request.headers.originator),
        body,
      });
      const turn = policyTurn(viewOf(body));
      if (turn.delayMs) await Bun.sleep(turn.delayMs);
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of reply(body, turn)) response.write(frame);
      response.end();
    })().catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return {
    url: `http://127.0.0.1:${port}/backend-api/codex`,
    /** OpenCode Go's `/v1` base, for Chat Completions. */
    chatUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    chatRequests,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

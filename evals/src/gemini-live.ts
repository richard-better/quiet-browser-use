import { z } from "zod";
import { sseFrame, type Usage } from "./codex/protocol";

export const LIVE_MODEL = "gemini-live-1";
const declaration = z.object({
  name: z.string(),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()),
});
type Tool = z.infer<typeof declaration>;
const command = z.object({
  id: z.string().optional(),
  name: z.string(),
  args: z.record(z.string(), z.unknown()),
});
const request = z.object({
  instructions: z.string(),
  tools: z.array(declaration),
  input: z.array(z.record(z.string(), z.unknown())),
});

export function validatedCommand(calls: unknown, tools: Tool[], jsonRequested = false) {
  const parsed = z.tuple([command]).safeParse(calls);
  if (!parsed.success) return;
  const [call] = parsed.data;
  const tool = tools.find((t) => t.name === call.name);
  if (!tool || /<ctrl\d+>|<\|[^|]*\|>/iu.test(JSON.stringify(call.args))) return;
  if (call.name === "report" && typeof call.args.answer === "string") {
    let nested: unknown;
    try {
      nested = JSON.parse(call.args.answer);
    } catch {
      /* Ordinary text. */
    }
    if (
      !jsonRequested &&
      nested &&
      typeof nested === "object" &&
      Object.hasOwn(nested, "answer") &&
      Object.keys(nested).length === 1
    )
      return;
  }
  if (z.fromJSONSchema(tool.parameters).safeParse(call.args).success) return call;
}

// Live accepts a subset of JSON Schema. Preserve the full contract for local validation.
function schema(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(schema);
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.anyOf)) return schema(obj.anyOf[0]);
  if (Array.isArray(obj.oneOf)) {
    const properties = Object.assign({}, ...obj.oneOf.map((branch) => branch.properties));
    properties.op = { type: "string", enum: obj.oneOf.map((branch) => branch.properties.op.const) };
    return schema({ type: "object", properties, required: ["op"] });
  }
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([k]) =>
        ["type", "properties", "items", "required", "description", "enum"].includes(k),
      )
      .map(([k, v]) => [
        k,
        k === "properties"
          ? Object.fromEntries(Object.entries(v as object).map(([field, s]) => [field, schema(s)]))
          : schema(v),
      ]),
  );
}

export function asResponse(call: z.infer<typeof command>, usage?: Usage) {
  const id = crypto.randomUUID().replaceAll("-", "");
  const item = {
    id: "fc_" + id,
    call_id: "call_" + id,
    type: "function_call",
    name: call.name,
    arguments: JSON.stringify(call.args),
    status: "completed",
  };
  const response = {
    id: "resp_" + id,
    object: "response",
    model: LIVE_MODEL,
    status: "completed",
    output: [item],
    ...(usage
      ? {
          usage: {
            input_tokens: usage.inputTokens,
            input_tokens_details: { cached_tokens: usage.cachedInputTokens },
            output_tokens: usage.outputTokens,
            output_tokens_details: { audio_tokens: usage.audioOutputTokens },
            total_tokens: usage.inputTokens + usage.outputTokens,
          },
        }
      : {}),
  };
  const events = [
    {
      type: "response.created",
      response: { id: response.id, model: LIVE_MODEL, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", arguments: "" },
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: item.arguments,
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  return new Response(
    events
      .map((e, sequence_number) => sseFrame(JSON.stringify({ ...e, sequence_number })))
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Result = { response?: Response; usage?: Usage; reason?: string };
export function openLive(key: string) {
  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: Bun.WebSocketOptions): WebSocket;
  };
  const ws = new Socket(
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    { headers: { "x-goog-api-key": key } },
  );
  return liveSession(ws);
}

export function liveSession(ws: WebSocket) {
  ws.binaryType = "arraybuffer";
  const opened = Promise.withResolvers<boolean>();
  ws.onopen = () => opened.resolve(true);
  ws.onclose = ws.onerror = () => opened.resolve(false);
  let previous: z.infer<typeof command> | undefined;
  let active = true;
  let busy = false;
  let jsonRequested = false;
  const close = () => {
    active = false;
    ws.close();
  };
  return {
    close,
    get active() {
      return active;
    },
    async propose(body: string, signal: AbortSignal): Promise<Result> {
      let usage: Usage | undefined = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      const reject = (reason: string) => {
        close();
        return { reason, usage };
      };
      if (!active || busy || signal.aborted) return reject("unavailable session");
      const data = request.safeParse(JSON.parse(body));
      if (!data.success) return reject("unsupported request");
      const { instructions, tools, input } = data.data;
      const last = input.at(-1);
      const parts = z
        .array(z.object({ type: z.literal("input_text"), text: z.string() }))
        .safeParse(last?.content);
      if (
        previous
          ? last?.type !== "function_call_output" || typeof last.output !== "string"
          : !parts.success || input.length !== 1
      )
        return reject("context changed or multimodal input");
      if (!previous && parts.success) {
        const task = parts.data[0]?.text.split("The browser is open:")[0] ?? "";
        jsonRequested = /\bJSON\b/iu.test(task);
      }
      busy = true;
      const result = Promise.withResolvers<Result>();
      const timeout = setTimeout(() => result.resolve(reject("command timeout")), 8000);
      const abort = () => result.resolve(reject("aborted"));
      signal.addEventListener("abort", abort, { once: true });
      const send = (payload: unknown) => ws.send(JSON.stringify(payload));
      let received: z.infer<typeof command> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (received) {
          previous = received;
          result.resolve({ response: asResponse(received, usage), usage });
        }
      };
      try {
        if (
          !(await Promise.race([opened.promise, result.promise.then(() => false)])) ||
          ws.readyState !== WebSocket.OPEN ||
          signal.aborted
        )
          return reject("connection unavailable");
        ws.onclose = ws.onerror = () => result.resolve(reject("disconnected"));
        ws.onmessage = ({ data }) => {
          try {
            const e = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
            if (e.setupComplete && parts.success)
              send({
                clientContent: {
                  turns: [{ role: "user", parts: parts.data.map(({ text }) => ({ text })) }],
                  turnComplete: true,
                },
              });
            const u = e.usageMetadata;
            if (u)
              usage = {
                audioOutputTokens:
                  u.responseTokensDetails?.find(
                    (part: { modality: string }) => part.modality === "AUDIO",
                  )?.tokenCount ?? 0,
                inputTokens: u.promptTokenCount ?? 0,
                cachedInputTokens: u.cachedContentTokenCount ?? 0,
                outputTokens: (u.responseTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
              };
            if (e.toolCall) {
              received = validatedCommand(e.toolCall.functionCalls, tools, jsonRequested);
              if (!received) return result.resolve(reject("invalid command"));
              grace = setTimeout(finish, 100);
            }
            if (received && usage) finish();
            if (!received && e.serverContent?.turnComplete) result.resolve(reject("no tool call"));
          } catch {
            result.resolve(reject("invalid Live event"));
          }
        };
        usage = undefined;
        if (previous)
          send({
            toolResponse: {
              functionResponses: [
                { id: previous.id, name: previous.name, response: { result: last?.output } },
              ],
            },
          });
        else
          send({
            setup: {
              model: "models/" + LIVE_MODEL,
              generationConfig: { responseModalities: ["AUDIO"], maxOutputTokens: 1024 },
              systemInstruction: {
                parts: [
                  {
                    text:
                      instructions +
                      "\nUse exactly one function call per turn. Never speak. Use the exact format requested by the user inside report.answer. If JSON is requested, serialize it once.",
                  },
                ],
              },
              tools: [
                {
                  functionDeclarations: tools.map((t) => ({
                    ...t,
                    parameters: schema(t.parameters),
                  })),
                },
              ],
            },
          });
        return await result.promise;
      } catch {
        return reject("send failed");
      } finally {
        busy = false;
        clearTimeout(timeout);
        clearTimeout(grace);
        signal.removeEventListener("abort", abort);
        ws.onmessage = ws.onclose = ws.onerror = null;
      }
    },
  };
}

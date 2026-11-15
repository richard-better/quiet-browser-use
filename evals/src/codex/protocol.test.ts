import { expect, test } from "bun:test";
import { ResponseStream, SseSplitter, responsesRequest, toCodexRequest } from "./protocol";

test("an api.openai.com request becomes a Codex request", () => {
  const body = toCodexRequest(
    responsesRequest.parse({
      model: "gpt-6.1-sol",
      instructions: "From the instructions field.",
      input: [
        { role: "system", content: "From a system message." },
        { role: "developer", content: [{ type: "input_text", text: "From a developer message." }] },
        { role: "user", content: "The task." },
        { role: "system", content: "A later system message stays in the input." },
      ],
      max_output_tokens: 32_768,
      temperature: 0.2,
      top_p: 0.9,
      store: true,
      include: ["message.output_text.logprobs"],
      reasoning: { effort: "medium" },
    }),
  );
  expect(body.instructions).toBe(
    "From the instructions field.\n\nFrom a system message.\n\nFrom a developer message.",
  );
  expect(body.input).toEqual([
    { role: "user", content: "The task." },
    { role: "system", content: "A later system message stays in the input." },
  ]);
  expect(body).not.toHaveProperty("max_output_tokens");
  expect(body).not.toHaveProperty("temperature");
  expect(body).not.toHaveProperty("top_p");
  expect(body).toMatchObject({
    store: false,
    stream: true,
    reasoning: { effort: "medium" },
    include: ["message.output_text.logprobs", "reasoning.encrypted_content"],
  });
});

test("a request without instructions or system messages gets Codex's default", () => {
  const body = toCodexRequest(responsesRequest.parse({ model: "gpt-6.1-sol", input: "Hello" }));
  expect(body.instructions).toBe("You are a helpful assistant.");
  expect(body.input).toEqual([{ role: "user", content: "Hello" }]);
});

test("event payloads are split across chunk boundaries, CRLF and a missing final blank line", () => {
  const splitter = new SseSplitter();
  const bytes = (text: string) => new TextEncoder().encode(text);
  expect(splitter.push(bytes('event: a\r\ndata: {"type":"a"}\r\n\r\nda'))).toEqual([
    '{"type":"a"}',
  ]);
  expect(splitter.push(bytes('ta: {"type":"b"}\n\ndata: [DONE]\n\ndata: {"type":"c"}'))).toEqual([
    '{"type":"b"}',
  ]);
  expect(splitter.end()).toEqual(['{"type":"c"}']);
});

test("a reply's usage is read, sideband events dropped, and an empty output filled in", () => {
  const stream = new ResponseStream();
  const item = { type: "message", id: "msg_1", content: [{ type: "output_text", text: "OK" }] };
  const forwarded = [
    { type: "response.created", response: { id: "resp_1", output: [] } },
    { type: "response.metadata", metadata: {} },
    { type: "codex.rate_limits", plan_type: "pro" },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        output: [],
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 5 },
      },
    },
  ].map((event) => stream.accept(JSON.stringify(event)));
  expect(forwarded.map((data) => (data ? JSON.parse(data).type : undefined))).toEqual([
    "response.created",
    undefined,
    undefined,
    "response.output_item.done",
    "response.completed",
  ]);
  expect(JSON.parse(forwarded[4]!).response.output).toEqual([item]);
  expect(stream.usage).toEqual({ inputTokens: 100, cachedInputTokens: 60, outputTokens: 5 });
  expect(stream.completed()).toMatchObject({ id: "resp_1", output: [item] });
});

test("a stream that never completes says so", () => {
  const stream = new ResponseStream();
  stream.accept(JSON.stringify({ type: "response.failed", response: { error: { code: "x" } } }));
  expect(() => stream.completed()).toThrow(/ended without a response.*response\.failed/);
});

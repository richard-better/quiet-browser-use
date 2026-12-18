import { expect, test } from "bun:test";
import { ResponseStream, SseSplitter } from "./codex/protocol";
import { liveSession, asResponse, validatedCommand } from "./gemini-live";

const tools = [
  {
    name: "report",
    parameters: {
      type: "object",
      properties: { answer: { type: "string" }, status: { type: "string" } },
      required: ["answer", "status"],
    },
  },
];
const report = (answer: string) => [{ name: "report", args: { answer, status: "done" } }];
test("reject interrupted output before a tool can receive it", () => {
  expect(validatedCommand(report("abc<ctrl94>thought\nmore<ctrl95>def"), tools)).toBeUndefined();
  expect(validatedCommand(report("abc<ctrl94>"), tools)).toBeUndefined();
  expect(validatedCommand([], tools)).toBeUndefined();
  expect(validatedCommand([...report("a"), ...report("b")], tools)).toBeUndefined();
  expect(validatedCommand([{ name: "report", args: { answer: "a" } }], tools)).toBeUndefined();
});
test("reject a duplicate answer envelope without rewriting legitimate JSON", () => {
  expect(validatedCommand(report('{"answer":"value"}'), tools)).toBeUndefined();
  expect(validatedCommand(report('{"answer":"value"}'), tools, true)?.args.answer).toBe(
    '{"answer":"value"}',
  );
  expect(validatedCommand(report('{"price":4}'), tools)?.args).toEqual({
    answer: '{"price":4}',
    status: "done",
  });
});

test("validated calls produce exactly one complete tool item with accounting", async () => {
  const call = validatedCommand(report("result"), tools)!;
  const response = asResponse(call, { inputTokens: 150, cachedInputTokens: 50, outputTokens: 20 });
  const decoder = new SseSplitter();
  const stream = new ResponseStream();
  const frames = decoder.push(new Uint8Array(await response.arrayBuffer()));
  for (const e of frames) stream.accept(e);
  expect(stream.completed()).toMatchObject({
    output: [{ name: "report", arguments: JSON.stringify(call.args) }],
  });
  expect(stream.usage).toEqual({ inputTokens: 150, cachedInputTokens: 50, outputTokens: 20 });
});

test("one session carries the next observation and permanently stops on malformed output", async () => {
  const sent: string[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(s: string) {
      sent.push(s);
    },
    close() {},
  } as unknown as WebSocket;
  const session = liveSession(ws);
  ws.onopen?.(new Event("open"));
  const event = (v: unknown) =>
    ws.onmessage?.(new MessageEvent("message", { data: JSON.stringify(v) }));
  const send = (input: unknown[]) =>
    session.propose(
      JSON.stringify({ input, tools, instructions: "Browser" }),
      new AbortController().signal,
    );
  const first = send([{ role: "user", content: [{ type: "input_text", text: "Read it" }] }]);
  await Bun.sleep(0);
  event({ setupComplete: {} });
  event({
    toolCall: { functionCalls: [{ ...report("result")[0], id: "id1" }] },
    usageMetadata: { promptTokenCount: 10, responseTokenCount: 12, thoughtsTokenCount: 4 },
  });
  const result = await first;
  expect(result.usage?.outputTokens).toBe(16);
  expect(result.response?.status).toBe(200);
  const next = send([{ type: "function_call_output", output: "review the page" }]);
  await Bun.sleep(0);
  expect(sent.map((v) => Object.keys(JSON.parse(v))[0])).toEqual([
    "setup",
    "clientContent",
    "toolResponse",
  ]);
  expect(JSON.parse(sent[2]!).toolResponse.functionResponses[0].id).toBe("id1");
  event({ toolCall: { functionCalls: report("<ctrl94>") } });
  expect((await next).reason).toBe("invalid command");
  expect(session.active).toBe(false);
});

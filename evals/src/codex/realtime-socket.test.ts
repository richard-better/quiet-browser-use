import { expect, test } from "bun:test";
import { realtimeTransport } from "./realtime-socket";
import { SseSplitter, ResponseStream } from "./protocol";

function session(incremental = false) {
  const sent: string[] = [];
  let closed = false;
  const socket = {
    readyState: WebSocket.OPEN,
    send(text: string) {
      sent.push(text);
    },
    close() {
      closed = true;
    },
    onmessage: null,
  } as unknown as WebSocket;
  return {
    transport: realtimeTransport(socket, incremental),
    sent,
    closed: () => closed,
    emit(data: string) {
      socket.onmessage?.(new MessageEvent("message", { data }));
    },
  };
}

test("stream deltas before completion, preserve usage and reuse the connection serially", async () => {
  const { transport, sent, emit } = session();
  const signal = new AbortController().signal;
  const request = () => transport.request('{"model":"test","service_tier":"priority"}', signal);
  const reader = request().body!.getReader();
  expect(JSON.parse(sent[0]!)).toEqual({
    model: "test",
    service_tier: "priority",
    type: "response.create",
  });
  expect(request).toThrow("unavailable");
  emit('{"type":"response.output_text.delta","delta":"click"}');
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('"delta":"click"');
  emit(
    '{"type":"response.completed","response":{"output":[],"usage":{"input_tokens":123,"output_tokens":5}}}',
  );
  const stream = new ResponseStream();
  const splitter = new SseSplitter();
  for (const event of splitter.push((await reader.read()).value!)) stream.accept(event);
  expect(stream.usage?.inputTokens).toBe(123);
  expect((await reader.read()).done).toBe(true);
  const second = request();
  emit('{"type":"response.failed"}');
  expect(await second.text()).toContain("response.failed");
  expect(sent.length).toBe(2);
});

test("aborting closes the connection so stale output cannot enter the next request", async () => {
  const { transport, closed } = session();
  const controller = new AbortController();
  const response = transport.request("{}", controller.signal);
  controller.abort();
  await expect(response.text()).rejects.toThrow("aborted");
  expect(closed()).toBe(true);
});

test("continue only exact histories and recover from an expired response before output", async () => {
  const { transport, sent, emit } = session(true);
  const signal = new AbortController().signal;
  const initial = { role: "user", content: "Find a page" };
  const tool = { type: "function_call", name: "page_run", call_id: "c", id: "fc", arguments: "{}" };
  const result = { type: "function_call_output", call_id: "c", output: "Done" };
  const run = (input: unknown[]) =>
    transport.request(JSON.stringify({ model: "test", input, store: false }), signal).text();
  const first = run([initial]);
  emit(
    JSON.stringify({
      type: "response.completed",
      response: { id: "resp1", output: [{ ...tool, status: "completed" }] },
    }),
  );
  await first;
  const history = [initial, tool, result];
  const next = run(history);
  expect(JSON.parse(sent[1]!)).toMatchObject({
    previous_response_id: "resp1",
    input: [result],
    store: false,
  });
  emit(JSON.stringify({ type: "error", error: { code: "previous_response_not_found" } }));
  expect(JSON.parse(sent[2]!).input).toEqual(history);
  expect(JSON.parse(sent[2]!)).not.toHaveProperty("previous_response_id");
  emit(JSON.stringify({ type: "response.completed", response: { id: "resp2", output: [tool] } }));
  expect(await next).not.toContain("previous_response_not_found");
  const changed = run([initial, tool, { ...result, output: "compacted" }, tool, result]);
  expect(JSON.parse(sent[3]!)).not.toHaveProperty("previous_response_id");
  emit('{"type":"response.failed"}');
  await changed;
  const last = run([...history, tool, result]);
  expect(JSON.parse(sent[4]!)).not.toHaveProperty("previous_response_id");
  emit('{"type":"response.completed"}');
  await last;
});

test("never replay a continuation after streamed output", async () => {
  const { transport, sent, emit } = session(true);
  const run = (input: string[]) =>
    transport
      .request(JSON.stringify({ model: "test", input }), new AbortController().signal)
      .text();
  const first = run(["a"]);
  emit('{"type":"response.completed","response":{"id":"a","output":[]}}');
  await first;
  const next = run(["a", "b"]);
  emit('{"type":"response.output_text.delta","delta":"hi"}');
  emit('{"type":"error","error":{"code":"previous_response_not_found"}}');
  expect(await next).toContain("previous_response_not_found");
  expect(sent).toHaveLength(2);
});

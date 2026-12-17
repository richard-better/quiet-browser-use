import { expect, test } from "bun:test";
import { realtimeTransport } from "./realtime-socket";
import { SseSplitter, ResponseStream } from "./protocol";

function session() {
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
    transport: realtimeTransport(socket),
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

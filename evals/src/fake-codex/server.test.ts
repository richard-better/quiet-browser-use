import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { SseSplitter } from "../codex/protocol";
import { RECORDED_SSE_EVENTS, startFakeCodex } from "./server";

const credential = { access: "fake-access", accountId: "fake-account" };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

async function fake(message = "OK") {
  const server = await startFakeCodex({ credential, policy: () => ({ message }) });
  stops.push(() => server.stop());
  return server;
}

const send = (url: string, body: Record<string, unknown>, access = credential.access) =>
  fetch(`${url}/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${access}`,
      "chatgpt-account-id": credential.accountId,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

const codexBody = (extra: Record<string, unknown> = {}) => ({
  model: "gpt-6.1-sol",
  instructions: "You are a helpful assistant.",
  input: [{ role: "user", content: [{ type: "input_text", text: "Reply exactly OK." }] }],
  store: false,
  stream: true,
  ...extra,
});

async function events(response: Response) {
  const splitter = new SseSplitter();
  const data = [...splitter.push(new Uint8Array(await response.arrayBuffer())), ...splitter.end()];
  return data.map((text) =>
    z.object({ type: z.string() }).catchall(z.json()).parse(JSON.parse(text)),
  );
}

const keys = (value: unknown) => Object.keys(z.record(z.string(), z.json()).parse(value)).sort();

test("a text reply has the recorded capture's events, in its order, with its fields", async () => {
  const server = await fake();
  const reply = await events(await send(server.url, codexBody()));
  // The fake always reasons first; the capture was made at effort none.
  const reasoning = reply.filter(
    (event) =>
      z.object({ item: z.object({ type: z.literal("reasoning") }) }).safeParse(event).success,
  );
  expect(reasoning.map((event) => event.type)).toEqual([
    "response.output_item.added",
    "response.output_item.done",
  ]);
  const rest = reply.filter((event) => !reasoning.includes(event));
  expect(rest.map((event) => event.type)).toEqual(RECORDED_SSE_EVENTS.map((event) => event.type));
  rest.forEach((event, index) => {
    const recorded = RECORDED_SSE_EVENTS[index]!;
    expect(keys(event)).toEqual(keys(recorded));
    if ("response" in recorded) expect(keys(event.response)).toEqual(keys(recorded.response));
    if ("item" in recorded) expect(keys(event.item)).toEqual(keys(recorded.item));
  });
  const completed = z
    .object({
      response: z.object({ usage: z.record(z.string(), z.json()), output: z.array(z.json()) }),
    })
    .parse(rest.at(-1));
  const recordedCompleted = z
    .object({ response: z.object({ usage: z.record(z.string(), z.json()) }) })
    .parse(RECORDED_SSE_EVENTS.at(-1));
  expect(keys(completed.response.usage)).toEqual(keys(recordedCompleted.response.usage));
  expect(completed.response.output).toHaveLength(2);
});

test("the fake refuses what the Codex backend refuses", async () => {
  const server = await fake();
  const status = async (body: Record<string, unknown>, access?: string) =>
    (await send(server.url, body, access)).status;
  expect(await status(codexBody(), "someone-else")).toBe(401);
  for (const field of ["max_output_tokens", "temperature", "top_p"])
    expect(await status(codexBody({ [field]: 1 }))).toBe(400);
  expect(await status(codexBody({ store: true }))).toBe(400);
  expect(await status(codexBody({ stream: false }))).toBe(400);
  expect(await status(codexBody({ instructions: undefined }))).toBe(400);
  expect(await status(codexBody({ previous_response_id: "resp_1" }))).toBe(400);
  expect(
    await status(
      codexBody({
        input: [{ type: "reasoning", id: "rs_1", encrypted_content: "forged", summary: [] }],
      }),
    ),
  ).toBe(400);
  expect(server.requests).toHaveLength(0);
});

test("reasoning the fake issued is accepted back, as the stateless backend requires", async () => {
  const server = await fake();
  const first = await events(await send(server.url, codexBody()));
  const reasoning = first
    .filter((event) => event.type === "response.output_item.done")
    .map((event) => event.item)
    .find((item) => z.object({ type: z.literal("reasoning") }).safeParse(item).success);
  const followUp = codexBody({
    input: [...codexBody().input, reasoning, { role: "user", content: "Again." }],
  });
  expect((await send(server.url, followUp)).status).toBe(200);
});

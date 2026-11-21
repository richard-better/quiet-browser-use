import { afterEach, expect, test } from "bun:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, tool, type LanguageModel } from "ai";
import { z } from "zod";
import { quietModel } from "../arms/quiet";
import { startFakeCodex } from "./server";

const credential = { access: "fake-access", accountId: "fake-account" };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

/** A one-pixel JPEG, base64 encoded. */
const PIXEL =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

/** Takes a screenshot first, then says how many images the tool results carried. */
async function fake() {
  const server = await startFakeCodex({
    credential,
    policy: (view) =>
      view.outputs.length
        ? { message: `saw ${view.images.length} image(s) in ${view.tools.join(",")}` }
        : { call: { name: "page_screenshot", arguments: {} } },
  });
  stops.push(() => server.stop());
  return server;
}

/** OpenCode needs a session header, which the proxy adds in a real run. */
const withSession: typeof fetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), "x-opencode-session": "s1" },
    }),
  { preconnect: fetch.preconnect },
);

const tools = {
  page_screenshot: tool({
    description: "Take a screenshot.",
    inputSchema: z.object({}),
    execute: async () => "screenshot",
    toModelOutput: () => ({
      type: "content" as const,
      value: [
        { type: "text" as const, text: "The page:" },
        {
          type: "file" as const,
          mediaType: "image/jpeg",
          data: { type: "data" as const, data: PIXEL },
        },
      ],
    }),
  }),
};

const ask = (model: LanguageModel) =>
  generateText({ model, prompt: "Look at the page.", tools, stopWhen: () => false, maxRetries: 0 });

test("Quiet's chat model sends a screenshot in a tool result as an image the model sees", async () => {
  const server = await fake();
  const model = quietModel({
    apiUrl: server.chatUrl,
    token: credential.access,
    model: "glm-5.3-flash",
    reasoningEffort: "low",
    promptCacheKey: "unused",
    fetch: withSession,
  });
  const result = await ask(model);
  expect(result.text).toBe("saw 1 image(s) in page_screenshot");
  expect(server.chatRequests.map((request) => request.body.reasoning_effort)).toEqual([
    "low",
    "low",
  ]);
});

test("a client that sends the screenshot as JSON text is refused", async () => {
  const server = await fake();
  const model = createOpenAICompatible({
    name: "opencode",
    baseURL: server.chatUrl,
    apiKey: credential.access,
    fetch: withSession,
  }).chatModel("glm-5.3-flash");
  await expect(ask(model)).rejects.toThrow("carries an image as JSON text");
});

test("a chat request without the session header is refused as OpenCode refuses it", async () => {
  const server = await fake();
  const response = await fetch(`${server.chatUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential.access}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "Hi" }] }),
  });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("missing x-opencode-session");
});

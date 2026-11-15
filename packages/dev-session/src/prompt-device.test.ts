import { expect, test } from "bun:test";
import { ROOT_CONVERSATION_ID } from "@quietlabs/durable-conversation/contracts";
import { QuietSessionClient } from "./client";
import type { QuietTransport } from "./transport";

const identity = {
  ownerId: "owner",
  datasetId: "dataset",
  conversationKey: "c",
  conversationId: ROOT_CONVERSATION_ID,
};

type SentInput = { type?: string; timeZone?: string; client?: string };

function promptedBody(device?: { timeZone: string; client: "web" | "ios" }) {
  const sent: SentInput[] = [];
  const transport: QuietTransport = {
    async send(request) {
      const body = request.body ? JSON.parse(new TextDecoder().decode(request.body)) : {};
      if (request.path === "/v1/durable/conversations")
        return {
          status: 200,
          body: new TextEncoder().encode(
            JSON.stringify({
              identity: { ownerId: "owner", datasetId: "dataset" },
              conversations: [
                {
                  ...identity,
                  metadata: { title: "t", archived: false },
                  message_count: 0,
                },
              ],
            }),
          ),
        };
      sent.push(body);
      return { status: 200, body: new TextEncoder().encode(JSON.stringify({ submissionId: 1 })) };
    },
    close() {},
  };
  return { client: new QuietSessionClient(transport, device), sent };
}

test("a prompt carries the owner's time zone and app when the client has a device", async () => {
  const { client, sent } = promptedBody({ timeZone: "Europe/Budapest", client: "web" });
  await client.prompt(identity, "hello");
  expect(sent[0]).toMatchObject({ type: "input", timeZone: "Europe/Budapest", client: "web" });
});

test("a prompt carries neither without a device", async () => {
  const { client, sent } = promptedBody();
  await client.prompt(identity, "hello");
  expect(sent[0]).not.toHaveProperty("timeZone");
  expect(sent[0]).not.toHaveProperty("client");
});

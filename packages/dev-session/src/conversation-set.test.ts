import { expect, test } from "bun:test";
import { ROOT_CONVERSATION_ID } from "@quietlabs/durable-conversation/contracts";
import { QuietSessionClient } from "./client";
import type { QuietTransport } from "./transport";

const dataset = { ownerId: "owner", datasetId: "dataset" };

type Listed = {
  ownerId: string;
  datasetId: string;
  conversationKey: string;
  conversationId: number;
  metadata: { title: string; archived: boolean };
  message_count: number;
  started_from?: { homeThreadId: string; runId: string };
};

function conversation(key: string, id: number = ROOT_CONVERSATION_ID, startedIn?: string) {
  const listed: Listed = {
    ...dataset,
    conversationKey: key,
    conversationId: id,
    metadata: { title: key, archived: false },
    message_count: 0,
  };
  if (startedIn) listed.started_from = { homeThreadId: startedIn, runId: `run-${key}` };
  return listed;
}

/** A runtime that only lists conversations, which is all `conversationSet` reads. */
function clientWith(conversations: Listed[]) {
  const transport: QuietTransport = {
    async send(request) {
      if (request.path !== "/v1/durable/conversations")
        throw new Error(`Unexpected ${request.path}`);
      return {
        status: 200,
        body: new TextEncoder().encode(JSON.stringify({ identity: dataset, conversations })),
      };
    },
    close() {},
  };
  return new QuietSessionClient(transport);
}

test("a conversation's set holds its threads at every depth and nothing unrelated", async () => {
  const client = clientWith([
    conversation("root"),
    conversation("root", 7), // a fork inside the root's key belongs to it
    conversation("unrelated"),
    conversation("thread-a", ROOT_CONVERSATION_ID, "root"),
    conversation("thread-b", ROOT_CONVERSATION_ID, "root"),
    conversation("thread-a-child", ROOT_CONVERSATION_ID, "thread-a"),
    conversation("thread-a-grandchild", ROOT_CONVERSATION_ID, "thread-a-child"),
    conversation("unrelated-thread", ROOT_CONVERSATION_ID, "unrelated"),
  ]);
  const root = { ...dataset, conversationKey: "root", conversationId: ROOT_CONVERSATION_ID };
  const set = await client.conversationSet(root);
  expect(set.map((item) => `${item.conversationKey}/${item.conversationId}`)).toEqual([
    `root/${ROOT_CONVERSATION_ID}`,
    "root/7",
    `thread-a/${ROOT_CONVERSATION_ID}`,
    `thread-b/${ROOT_CONVERSATION_ID}`,
    `thread-a-child/${ROOT_CONVERSATION_ID}`,
    `thread-a-grandchild/${ROOT_CONVERSATION_ID}`,
  ]);
});

test("a thread that names its own descendant as parent cannot loop the walk", async () => {
  const client = clientWith([
    conversation("root"),
    conversation("a", ROOT_CONVERSATION_ID, "root"),
    conversation("root-again", ROOT_CONVERSATION_ID, "a"),
    conversation("a", 3, "root-again"),
  ]);
  const root = { ...dataset, conversationKey: "root", conversationId: ROOT_CONVERSATION_ID };
  const set = await client.conversationSet(root);
  expect(new Set(set.map((item) => item.conversationKey))).toEqual(
    new Set(["root", "a", "root-again"]),
  );
});

test("a root outside the authenticated dataset is refused", async () => {
  const client = clientWith([conversation("root")]);
  await expect(
    client.conversationSet({
      ...dataset,
      conversationKey: "missing",
      conversationId: ROOT_CONVERSATION_ID,
    }),
  ).rejects.toThrow("unavailable");
});

import { expect, test } from "bun:test";
import { chatsUpdateSchema, chatSummarySchema } from "./chat-summary";

const chat = {
  id: "thread-1",
  conversationKey: "thread-1",
  conversationId: 1,
  title: "Morning brief",
  archived: false,
  pinned: false,
  origin: "schedule",
  lastMessage: { by: "quiet", text: "Three meetings today.", at: 1 },
  messageCount: 1,
  running: false,
};

test("a chat says who started it and its newest message", () => {
  expect(chatSummarySchema.parse(chat)).toEqual(chat);
  expect(chatSummarySchema.safeParse({ ...chat, origin: "cron" }).success).toBe(false);
  expect(
    chatSummarySchema.safeParse({ ...chat, lastMessage: { by: "tool", text: "ok" } }).success,
  ).toBe(false);
});

test("the list arrives whole and then as the chats that changed", () => {
  expect(
    chatsUpdateSchema.parse({ type: "chats.changed", subscriptionId: "s", seq: 2, removed: ["a"] }),
  ).toMatchObject({ removed: ["a"] });
  expect(
    chatsUpdateSchema.safeParse({
      type: "chats.list",
      subscriptionId: "s",
      seq: 0,
      identity: { ownerId: "owner", datasetId: "dataset" },
    }).success,
  ).toBe(false);
});

import { describe, expect, test } from "bun:test";
import { chatDeepLink, chatLink, chatLinkThreadId } from "./chat-link";
import { durableThreadId } from "./projection";

describe("chat links", () => {
  test("link a main chat by its key and a helper by key and conversation id", () => {
    const main = durableThreadId({ conversationKey: "c0671264-60d2", conversationId: 1 });
    const helper = durableThreadId({ conversationKey: "c0671264-60d2", conversationId: 7 });
    expect(chatLink(main)).toBe("/chat/c0671264-60d2");
    expect(chatLink(helper)).toBe("/chat/c0671264-60d2%3A7");
    expect(chatLinkThreadId(chatLink(main))).toBe(main);
    expect(chatLinkThreadId(chatLink(helper))).toBe(helper);
  });

  test("round trip ids that need encoding", () => {
    expect(chatLinkThreadId(chatLink("stored thread/one"))).toBe("stored thread/one");
  });

  test("read deep links in every iOS build's scheme", () => {
    expect(chatDeepLink("trip:2", "quiet-dev")).toBe("quiet-dev://chat/trip%3A2");
    for (const scheme of ["quiet", "quiet-staging", "quiet-dev"])
      expect(chatLinkThreadId(chatDeepLink("trip", scheme))).toBe("trip");
    expect(chatLinkThreadId("/chat/trip?view=focused#end")).toBe("trip");
  });

  test("name no thread for other links", () => {
    for (const link of [
      "/chat/new",
      "/chat/",
      "/chat/trip/more",
      "/chat/%E0%A4%A",
      "/threads/trip?conversationId=1",
      "https://example.com/chat/trip",
      "other://chat/trip",
      "L5mpik8M7",
    ])
      expect(chatLinkThreadId(link)).toBeUndefined();
  });
});

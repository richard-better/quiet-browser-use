import { describe, expect, test } from "bun:test";
import { replyPreviewText, replyTextFallback, uiUnavailableText } from "./plain-text";

describe("replyPreviewText", () => {
  test("a reply of only an edit fence reads as its block's fallback, not the fence line", () => {
    const markdown = '```openui-lang extends="898:0"\nroot = Stack([Text("Hi")])\n```';
    expect(replyPreviewText(markdown, [{ fenceOrdinal: 0, fallback: "Hi\n- one" }])).toBe(
      "Hi - one",
    );
  });

  test("a reply with words of its own previews only them; its blocks drop", () => {
    const markdown = 'Before\n\n```openui-lang extends="898:0"\nroot = x\n```\n';
    expect(replyPreviewText(markdown, [{ fenceOrdinal: 0, fallback: "Friday: pick 19:00" }])).toBe(
      "Before",
    );
    expect(replyPreviewText("Hi\n\n```openui-lang\nroot = Stack([")).toBe("Hi");
  });

  test("a reply of only a block without a fallback reads as unavailable", () => {
    const markdown = '```openui-lang extends="898:0"\nroot = x\n```\n';
    expect(replyPreviewText(markdown)).toBe(uiUnavailableText);
    expect(replyPreviewText(markdown, [{ fenceOrdinal: 0, fallback: " " }])).toBe(
      uiUnavailableText,
    );
  });

  test("Markdown loses its syntax and whitespace collapses", () => {
    expect(
      replyPreviewText(
        '# Title\n\nSome **bold** and _soft_ with [a link](https://x.test) and `code`.\n\n- one\n- two\n\n::preview{file="a.html"}\n',
      ),
    ).toBe("Title Some bold and soft with a link and code. one two");
  });
});

describe("replyTextFallback", () => {
  const markdown =
    "Here you go.\n\n```openui-lang\nroot = Stack([])\n```\n\nAnd more.\n\n```openui-lang\nroot = Stack([])\n```\n";

  test("replaces each block with its fallback and keeps prose", () => {
    expect(replyTextFallback(markdown, [{ fenceOrdinal: 0, fallback: "Inbox: 2 rows" }])).toBe(
      `Here you go.\n\nInbox: 2 rows\n\nAnd more.\n\n${uiUnavailableText}`,
    );
  });

  test("leaves replies without blocks alone", () => {
    expect(replyTextFallback("Just text.", [])).toBe("Just text.");
  });

  test("keeps other code fences", () => {
    expect(replyTextFallback("```ts\nx\n```", [])).toBe("```ts\nx\n```");
  });
});

import { describe, expect, test } from "bun:test";
import { maxTrailingCaptionLength, trailingText } from "./details";

describe("trailingText", () => {
  test("blank text is nothing", () => {
    expect(trailingText(" \n\n ")).toEqual({ kind: "none" });
  });

  test("one short sentence stays a caption", () => {
    expect(trailingText("  Prices were checked this morning.\n")).toEqual({
      kind: "caption",
      text: "Prices were checked this morning.",
    });
  });

  test("the length limit is inclusive", () => {
    const edge = "a".repeat(maxTrailingCaptionLength);
    expect(trailingText(edge).kind).toBe("caption");
    expect(trailingText(`${edge}a`).kind).toBe("details");
  });

  test("several sentences, paragraphs, lists and headings fold, unchanged", () => {
    for (const text of [
      "One. Two.",
      "One.\n\nTwo.",
      "- a\n- b",
      "1. a",
      "# Heading",
      "> quote",
      "```\ncode\n```",
      "x".repeat(maxTrailingCaptionLength + 1),
    ]) {
      expect(trailingText(text)).toMatchObject({ kind: "details", text });
    }
  });

  test("a short opening sentence stays in view and the rest folds", () => {
    const text =
      "**18,770 Ft for all three**, before delivery. Prices are the shop's, retrieved today.";
    expect(trailingText(text)).toEqual({
      kind: "details",
      text,
      lead: {
        text: "**18,770 Ft for all three**, before delivery.",
        rest: "Prices are the shop's, retrieved today.",
      },
    });
    expect(trailingText("One.\n\nTwo.")).toMatchObject({ lead: { text: "One.", rest: "Two." } });
    for (const text of ["- a\n- b", "# Heading\n\nMore.", `${"x".repeat(150)}. Two.`])
      expect(trailingText(text)).toEqual({ kind: "details", text });
  });
});

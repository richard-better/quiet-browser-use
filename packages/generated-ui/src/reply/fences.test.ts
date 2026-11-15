import { describe, expect, test } from "bun:test";
import { scanOpenUiFences, type OpenUiSegment } from "./fences";

const blocks = (markdown: string) =>
  scanOpenUiFences(markdown).filter((s): s is OpenUiSegment => s.kind === "openui");

describe("scanOpenUiFences", () => {
  test("splits prose and blocks with offsets", () => {
    const markdown = "Intro\n```openui-lang\nroot = Stack([])\n```\nOutro\n";
    const segments = scanOpenUiFences(markdown);
    expect(segments.map((s) => s.kind)).toEqual(["text", "openui", "text"]);
    const block = segments.find((s): s is OpenUiSegment => s.kind === "openui");
    if (!block) throw new Error("expected a block");
    expect(block.source).toBe("root = Stack([])");
    expect(block.complete).toBe(true);
    expect(markdown.slice(block.start, block.end)).toBe("```openui-lang\nroot = Stack([])\n```\n");
    expect(markdown.slice(block.sourceStart, block.sourceEnd)).toBe(block.source);
    expect(segments.map((s) => markdown.slice(s.start, s.end)).join("")).toBe(markdown);
  });

  test("reads the extends attribute and numbers blocks", () => {
    const found = blocks(
      '```openui-lang\na = 1\n```\n\n```openui-lang extends="entry-7:0" extra="x"\nb = 2\n```',
    );
    expect(found.map((b) => b.ordinal)).toEqual([0, 1]);
    expect(found[0]?.attributes).toEqual({ extends: undefined });
    expect(found[1]?.attributes).toEqual({ extends: "entry-7:0" });
  });

  test("accepts tilde fences", () => {
    const found = blocks("~~~openui-lang\nroot = Stack([])\n~~~");
    expect(found).toHaveLength(1);
    expect(found[0]?.complete).toBe(true);
  });

  test("ignores other languages and keeps them as text", () => {
    const segments = scanOpenUiFences("```ts\nconst a = 1\n```\n```openui\nx\n```\n");
    expect(segments.map((s) => s.kind)).toEqual(["text"]);
  });

  test("a longer outer fence protects an openui example", () => {
    const markdown = "````md\n```openui-lang\nroot = Stack([])\n```\n````\n";
    expect(blocks(markdown)).toHaveLength(0);
  });

  test("a shorter fence inside does not close a longer block", () => {
    const found = blocks('````openui-lang\nroot = Text("```")\n````');
    expect(found[0]?.source).toBe('root = Text("```")');
    expect(found[0]?.complete).toBe(true);
  });

  test("a tilde line does not close a backtick fence", () => {
    const found = blocks("```openui-lang\na = 1\n~~~\nb = 2\n```");
    expect(found[0]?.source).toBe("a = 1\n~~~\nb = 2");
  });

  test("an unterminated fence is incomplete and runs to the end", () => {
    const found = blocks("Text\n```openui-lang\nroot = Stack([a,");
    expect(found).toHaveLength(1);
    expect(found[0]?.complete).toBe(false);
    expect(found[0]?.source).toBe("root = Stack([a,");
  });

  test("indented four spaces is code, not a fence", () => {
    expect(blocks("    ```openui-lang\n    a = 1\n    ```")).toHaveLength(0);
  });

  test("inline triple backticks are not a fence", () => {
    expect(blocks("```openui-lang``` inline")).toHaveLength(0);
  });

  test("handles CRLF", () => {
    const found = blocks("```openui-lang\r\nroot = Stack([])\r\n```\r\nafter");
    expect(found[0]?.source).toBe("root = Stack([])");
  });

  test("an empty block is complete with empty source", () => {
    const found = blocks("```openui-lang\n```");
    expect(found[0]).toMatchObject({ source: "", complete: true });
  });
});

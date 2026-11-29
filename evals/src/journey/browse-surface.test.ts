import { expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  browseChangedPage,
  browseModelOutput,
  browseSurface,
  trimBrowseHistory,
} from "./browse-surface";
import { answerFormatRule, codeGuidance, completionGuidance, journeySystemPrompt } from "./prompt";
import { SUPERSEDED } from "./page-history";
import { hashSurface } from "../arms/browse";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

test("Browse text stays verbatim and every image is a native part", () => {
  const output = browseModelOutput({
    content: [
      { type: "text", text: "tab: 12\n\nA page" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
      { type: "image", mimeType: "image/jpeg", data: "BBBB" },
    ],
  });
  expect(output).toEqual({
    type: "content",
    value: [
      { type: "text", text: "tab: 12\n\nA page" },
      { type: "file", mediaType: "image/png", data: { type: "data", data: "AAAA" } },
      { type: "file", mediaType: "image/jpeg", data: { type: "data", data: "BBBB" } },
    ],
  });
});

test("Browse's system prompt contains stock guidance and shared task rules without Quiet's facade", () => {
  const instructions = "Use Browse's stock tools.\nKeep this line.";
  const prompt = journeySystemPrompt("guarded", instructions);
  expect(prompt).toEndWith(instructions);
  expect(prompt).toContain(completionGuidance);
  expect(prompt).toContain(answerFormatRule);
  expect(prompt).not.toContain(codeGuidance);
  expect(prompt).not.toContain("Use authenticate");
  expect(hashSurface([], instructions)).not.toBe(hashSurface([], instructions + " "));
});

test("Browse's turn guard follows tool names and the execute aftermath", () => {
  expect(browseChangedPage("eval", { expression: '"navigate"' }, text("navigate"))).toBe(false);
  expect(browseChangedPage("navigate", { url: "https://example.com" }, text("{}"))).toBe(true);
  expect(browseChangedPage("execute", {}, text("tab: 12\n\nDone\n\nPage: 1 navigation"))).toBe(
    true,
  );
  expect(browseChangedPage("snapshot", {}, { ...text("failed"), isError: true })).toBe(true);
});

function read(id: string, tab: number, toolName = "snapshot", extra = {}): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: id, toolName, input: { tab, mode: "aria", ...extra } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName,
          output: browseModelOutput(text(id.repeat(5000))),
        },
      ],
    },
  ];
}

test("a plain full snapshot supersedes only its own tab, preserving finds and execute output", () => {
  const messages = [
    ...read("a", 1),
    ...read("b", 2),
    ...read("c", 1, "snapshot", { find: "policy" }),
    ...read("d", 1, "execute"),
    ...read("e", 1),
  ];
  const trimmed = trimBrowseHistory(messages);
  expect(JSON.stringify(trimmed[1])).toContain(SUPERSEDED);
  for (const index of [3, 5, 7, 9]) expect(trimmed[index]).toEqual(messages[index]);
  expect(messages[1]).not.toEqual(trimmed[1]);
});

test("each surface's stopped calls resume at the next model turn", async () => {
  const calls: string[] = [];
  const surface = browseSurface({
    instructions: "stock",
    terminal: () => undefined,
    definitions: ["navigate", "snapshot"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
    })),
    call: async (name) => {
      calls.push(name);
      return text("ok");
    },
  });
  const options = { toolCallId: "1", messages: [], context: undefined };
  await surface.tools.navigate!.execute!({}, options);
  const stopped = await surface.tools.snapshot!.execute!({}, options);
  expect(stopped).toMatchObject({ isError: true });
  surface.endTurn();
  await surface.tools.snapshot!.execute!({}, options);
  expect(calls).toEqual(["navigate", "snapshot"]);
});

test("a failed snapshot cannot supersede page text and a scoped read cannot erase a full page", () => {
  const messages = [...read("a", 1), ...read("b", 1, "snapshot", { within: "main" })];
  expect(trimBrowseHistory(messages)).toEqual(messages);
  const failed = [...read("c", 1)];
  failed[1] = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "c",
        toolName: "snapshot",
        output: browseModelOutput({ ...text("Cannot read the page"), isError: true }),
      },
    ],
  };
  expect(trimBrowseHistory([...messages, ...failed])).toEqual([...messages, ...failed]);
});

test("compact snapshots keep their selected excerpts even after another compact read", () => {
  const messages = [
    ...read("a", 1, "snapshot", { mode: "compact" }),
    ...read("b", 1, "snapshot", { mode: "compact" }),
  ];
  expect(trimBrowseHistory(messages)).toEqual(messages);
});

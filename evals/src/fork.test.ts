import { expect, test } from "bun:test";
import { decisionOf, withPrompt } from "./fork";

test("a fork's current prompt replaces the system message and the tools, and nothing else", () => {
  const recorded = {
    model: "glm-5.3-flash",
    reasoning_effort: "high",
    messages: [
      { role: "system", content: "old prompt" },
      { role: "user", content: "the task" },
      { role: "tool", content: "a page" },
    ],
    tools: [{ type: "function", function: { name: "old_tool" } }],
  };
  const forked = withPrompt(recorded, {
    system: { role: "system", content: "new prompt" },
    tools: [{ type: "function", function: { name: "new_tool" } }],
  });
  expect(forked).toEqual({
    ...recorded,
    messages: [{ role: "system", content: "new prompt" }, ...recorded.messages.slice(1)],
    tools: [{ type: "function", function: { name: "new_tool" } }],
  });
});

test("a reply's decision is its tool calls, or its text when it called none", () => {
  const reply = (message: object) => JSON.stringify({ choices: [{ message }] });
  expect(
    decisionOf(
      reply({
        content: "Clicking.",
        tool_calls: [{ index: 0, function: { name: "page_click", arguments: '{"ref":"e1"}' } }],
      }),
    ),
  ).toEqual(['page_click {"ref":"e1"}']);
  expect(decisionOf(reply({ content: "Done: 42." }))).toEqual(["(text) Done: 42."]);
});

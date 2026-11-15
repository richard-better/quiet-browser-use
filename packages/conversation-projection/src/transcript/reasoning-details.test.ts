import { expect, test } from "bun:test";
import { reasoningDetailsBody } from "./reasoning-details";

test("removes only the leading reasoning heading", () => {
  for (const title of ["**Inspecting files**", "__Inspecting files__", "## Inspecting files"]) {
    expect(reasoningDetailsBody(`${title}\n\nReading \`START.md\`.\n\n## Next\nContinue.`)).toBe(
      "Reading `START.md`.\n\n## Next\nContinue.",
    );
  }
});

test("preserves untitled reasoning, inline emphasis, and code", () => {
  for (const text of [
    "Inspecting files.\n\nMore details.",
    "**Important** details follow.",
    "```\n# Not a heading\n```",
  ])
    expect(reasoningDetailsBody(text)).toBe(text);
  expect(reasoningDetailsBody("**Inspecting files**")).toBe("");
});

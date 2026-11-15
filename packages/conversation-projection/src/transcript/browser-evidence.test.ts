import { test } from "node:test";
import assert from "node:assert/strict";
import { browserMilestones } from "./browser-evidence";
import { projectQuietToolBlocks } from "./transcript";

test("browser milestones retain tool order, deduplicate and reject invalid or unrelated envelopes", () => {
  const first = {
    artifactId: "74b7b499-c3a7-49d9-8db6-7c830170b5d9",
    tab: "tab",
    title: "First",
    url: "https://example.com",
    capturedAt: 1,
  };
  const second = { ...first, artifactId: "74b7b499-c3a7-49d9-8db6-7c830170b5d8", title: "Second" };
  const blocks = projectQuietToolBlocks([
    {
      id: "one",
      name: "browser_manage",
      status: "completed",
      result: "Opened the page",
      browser: { milestone: first },
    },
    {
      id: "duplicate",
      name: "browser_run",
      status: "completed",
      result: "Ran the script",
      browser: { milestone: first },
    },
    {
      id: "unrelated",
      name: "bash",
      status: "completed",
      result: "Ran a command",
      browser: { milestone: second },
    },
    {
      id: "invalid",
      name: "browser_run",
      status: "completed",
      result: "Ran the script",
      browser: { milestone: { ...second, artifactId: "../secret" } },
    },
    {
      id: "text-only",
      name: "browser_run",
      status: "completed",
      result: JSON.stringify({ details: { milestone: second } }),
    },
    {
      id: "page",
      name: "page_click",
      status: "completed",
      result: "Clicked",
      browser: { milestone: second },
    },
  ]);
  assert.deepEqual(browserMilestones(blocks), [first, second]);
});

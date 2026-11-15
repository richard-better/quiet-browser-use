import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  fileEditDisplay,
  generatedImagePath,
  groupToolActivities,
  latestTranscriptPlanSteps,
  normalizeToolCalls,
  projectQuietTranscript,
  stripGeneratedImageEchoes,
  toolArgumentRows,
  toolDisplayTitle,
  toolResultDisplay,
  toolSearchHits,
  toolStatusDetail,
  toolRenderKind,
} from "./transcript";
import type { ChatMessage } from "../messages/messages";

describe("persisted assistant turn activity grouping", () => {
  test("a result that lands after an owner message still belongs to its call", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Find flights" },
      {
        role: "assistant",
        tool_calls: [
          { tid: "wait", name: "thread_wait", args: { threads: ["t"] }, status: "completed" },
        ],
      },
      { role: "user", content: "I unblocked Skyscanner for you.", steering: true },
      { role: "tool", tool_call_id: "wait", content: '{"reported":[]}' },
      { role: "assistant", content: "Thanks." },
    ];

    const projection = projectQuietTranscript(messages, { settled: true, groupActivities: false });
    const [block] = projection.entries[1]?.tools ?? [];
    const call = block?.kind === "activity" ? block.views[0]?.call : undefined;
    assert.equal(call?.preview, '{"reported":[]}');
    // The owner's message stays a message with no tool calls of its own.
    assert.deepEqual(projection.entries[2]?.tools, []);
  });

  test("does not move tool runs across surrounding thinking segments", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Do the work" },
      { role: "assistant", reasoning: "Planning" },
      { role: "assistant", tool_calls: [{ name: "read" }] },
      { role: "assistant", reasoning: "Checking" },
      { role: "assistant", tool_calls: [{ name: "bash" }, { name: "write_file" }] },
      { role: "assistant", content: "Done" },
    ];

    const groups = groupToolActivities(messages);
    assert.equal(groups.has(messages[2]!), false);
    assert.equal(groups.has(messages[4]!), false);
    assert.equal(groups.has(messages[1]!), false);
    assert.equal(groups.has(messages[3]!), false);
  });

  test("merges consecutive reasoning-only rows from the same run into one entry (#146)", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Find the flight" },
      { role: "assistant", reasoning: "The ", run_id: "run-1" },
      { role: "assistant", reasoning: "quick ", run_id: "run-1" },
      { role: "assistant", reasoning: "brown fox", run_id: "run-1" },
      { role: "assistant", content: "Done" },
    ];

    const projection = projectQuietTranscript(messages, { settled: true });
    const reasoningEntries = projection.entries.filter((entry) => Boolean(entry.message.reasoning));
    assert.equal(reasoningEntries.length, 1);
    assert.equal(reasoningEntries[0]?.message.reasoning, "The quick brown fox");
  });

  test("a tool call splits reasoning blocks, and rows from different runs never merge (#146)", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Find the flight" },
      { role: "assistant", reasoning: "Planning", run_id: "run-1" },
      { role: "assistant", reasoning: " ahead", run_id: "run-1" },
      { role: "assistant", tool_calls: [{ name: "search" }] },
      { role: "assistant", reasoning: "Wrapping up", run_id: "run-1" },
      { role: "assistant", reasoning: "Starting fresh", run_id: "run-2" },
      { role: "assistant", content: "Done" },
    ];

    const projection = projectQuietTranscript(messages, { settled: true });
    const reasoningEntries = projection.entries.filter((entry) => Boolean(entry.message.reasoning));
    assert.deepEqual(
      reasoningEntries.map((entry) => entry.message.reasoning),
      ["Planning ahead", "Wrapping up", "Starting fresh"],
    );
  });

  test("coalesces contiguous stored tool snapshots into one run", () => {
    const first: ChatMessage = { role: "assistant", tool_calls: [{ name: "read" }] };
    const second: ChatMessage = { role: "assistant", tool_calls: [{ name: "bash" }] };
    const groups = groupToolActivities([first, second, { role: "assistant", content: "Done" }]);
    assert.deepEqual(groups.get(first), [{ name: "read" }, { name: "bash" }]);
    assert.equal(groups.get(second), null);
  });

  test("never groups across a user-message turn boundary", () => {
    const first: ChatMessage = { role: "assistant", tool_calls: [{ name: "bash" }] };
    const second: ChatMessage = { role: "assistant", tool_calls: [{ name: "bash" }] };
    const groups = groupToolActivities([first, { role: "user", content: "Next" }, second]);
    assert.equal(groups.size, 0);
  });

  test("uses hidden tool-result messages to complete persisted cards", () => {
    const assistant: ChatMessage = {
      role: "assistant",
      tool_calls: [{ tid: "call-1", name: "bash", args: { command: "pwd" } }],
    };
    const messages: ChatMessage[] = [
      { role: "user", content: "Run it" },
      assistant,
      { role: "tool_result", tool_call_id: "call-1", content: "/workspace" },
      { role: "assistant", content: "Done" },
    ];
    const events = groupToolActivities(messages).get(assistant);
    assert.ok(events);
    const calls = normalizeToolCalls(events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.completed, true);
    assert.equal(toolResultDisplay(calls[0]!)?.text, "/workspace");
  });
});

describe("tool card normalization", () => {
  test("preserves specialized tool render order and hides settled noise", () => {
    const calls = normalizeToolCalls([
      { name: "bash", preview: "ok" },
      { name: "plan", args: { plan: [] } },
      {
        name: "patch",
        args: { path: "/workspace/app.ts" },
        preview: { inline_diff: "--- a/app.ts\n+++ b/app.ts\n-old\n+new" },
      },
      { name: "write_file", args: { path: "/workspace/new.ts" }, preview: "written" },
    ]);
    assert.deepEqual(calls.map(toolRenderKind), ["activity", "silent", "file_edit", "file_edit"]);
  });

  test("keeps failed and live card tools out of surrounding activity runs", () => {
    const calls = normalizeToolCalls([
      { name: "image_generate", is_error: true, preview: "provider unavailable" },
      { name: "image_generate", args: { prompt: "A lighthouse" } },
    ]);
    assert.deepEqual(calls.map(toolRenderKind), ["image", "image"]);
  });

  test("extracts file edit diffs, paths, and line statistics", () => {
    const [call] = normalizeToolCalls([
      {
        name: "patch",
        args: { path: "/workspace/app.ts" },
        preview: {
          inline_diff: "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1,2 @@\n-old\n+new\n+again",
        },
      },
    ]);
    assert.ok(call);
    assert.deepEqual(fileEditDisplay(call), {
      path: "/workspace/app.ts",
      diff: "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1,2 @@\n-old\n+new\n+again",
      added: 2,
      removed: 1,
    });
  });

  test("consolidates landed edits by path in first-touched order", () => {
    const projection = projectQuietTranscript(
      [
        {
          role: "assistant",
          tool_calls: [
            {
              name: "patch",
              args: { path: "/workspace/app.ts" },
              preview: { inline_diff: "--- a/app.ts\n+++ b/app.ts\n-old\n+new" },
            },
            {
              name: "write_file",
              args: { path: "/workspace/new.ts" },
              preview: { inline_diff: "--- /dev/null\n+++ b/new.ts\n+created" },
            },
            {
              name: "edit_file",
              args: { path: "/workspace/app.ts" },
              preview: { inline_diff: "--- a/app.ts\n+++ b/app.ts\n+again" },
            },
            {
              name: "patch",
              args: { path: "/workspace/failed.ts" },
              is_error: true,
              preview: { inline_diff: "--- a/failed.ts\n+++ b/failed.ts\n+not-landed" },
            },
          ],
        },
      ],
      { settled: true },
    );
    assert.deepEqual(projection.entries.at(-1)?.changedFiles, [
      { path: "/workspace/app.ts", name: "app.ts", added: 2, removed: 1 },
      { path: "/workspace/new.ts", name: "new.ts", added: 1, removed: 0 },
    ]);
  });

  test("hoists the latest plan snapshot into the composer status stack", () => {
    assert.deepEqual(
      latestTranscriptPlanSteps([
        {
          role: "assistant",
          tool_calls: [
            {
              name: "plan",
              args: {
                plan: [
                  { id: "1", content: "Audit messages", status: "in_progress" },
                  { id: "2", content: "Verify images", status: "pending" },
                ],
              },
            },
          ],
        },
      ]),
      [
        { id: "1", content: "Audit messages", status: "in_progress" },
        { id: "2", content: "Verify images", status: "pending" },
      ],
    );
  });
  test("promotes successful generated images and removes duplicate prose echoes", () => {
    const call = normalizeToolCalls([
      {
        event_type: "tool_complete",
        name: "image_generate",
        preview: JSON.stringify({ success: true, host_image: "/workspace/render.png" }),
      },
    ])[0];
    assert.ok(call);
    assert.equal(generatedImagePath(call), "/workspace/render.png");
    assert.equal(
      stripGeneratedImageEchoes("Finished\n\nMEDIA:/workspace/render.png\n/workspace/render.png", [
        "/workspace/render.png",
      ]),
      "Finished",
    );
  });
  test("merges live start and completion snapshots by stable ID", () => {
    const calls = normalizeToolCalls([
      { event_type: "tool", tid: "call-1", name: "bash", args: { command: "pwd" } },
      {
        event_type: "tool_complete",
        tid: "call-1",
        name: "bash",
        preview: '{"output":"/workspace\\n","exit_code":0}',
        duration: 0.34,
      },
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.completed, true);
    assert.equal(calls[0]?.duration, 0.34);
    assert.deepEqual(toolArgumentRows(calls[0]?.args), [{ key: "command", value: "pwd" }]);
    assert.equal(toolResultDisplay(calls[0]!)?.text, "/workspace");
    assert.equal(toolStatusDetail(calls[0]!), "Completed in 0.3s");
  });

  test("uses readable titles for current tool rows and a generic fallback", () => {
    const calls = normalizeToolCalls([
      { name: "read", args: { path: "./package.json" }, preview: { content: "{}" } },
      { name: "web_search", args: { query: "Quiet message rendering" }, preview: [] },
      {
        name: "browser_open",
        args: { url: "https://example.com/docs" },
        preview: { success: true },
      },
      { name: "bash", args: { command: "bun test" }, preview: { output: "pass" } },
      { name: "custom_tool_name", preview: "done" },
    ]);
    assert.deepEqual(calls.map(toolDisplayTitle), [
      "Read package.json",
      "Searched “Quiet message rendering”",
      "Browser open",
      "Ran bun test",
      "Custom tool name",
    ]);
    assert.equal(
      toolDisplayTitle(normalizeToolCalls([{ name: "read", args: { path: "notes.md" } }])[0]!),
      "Reading notes.md",
    );
  });

  test("extracts actionable web search hits from nested result envelopes", () => {
    const [call] = normalizeToolCalls([
      {
        name: "web_search",
        args: { query: "Quiet" },
        preview: {
          data: {
            web: [
              {
                title: "Quiet docs",
                url: "https://example.com/docs",
                snippet: "Desktop documentation",
              },
              { name: "Release notes", href: "https://example.com/releases" },
            ],
          },
        },
      },
    ]);
    assert.ok(call);
    assert.deepEqual(toolSearchHits(call), [
      {
        title: "Quiet docs",
        url: "https://example.com/docs",
        snippet: "Desktop documentation",
      },
      { title: "Release notes", url: "https://example.com/releases" },
    ]);
  });

  test("summarizes multi-tool runs by current activity category", () => {
    const summaryFor = (messages: ChatMessage[]) =>
      projectQuietTranscript(messages, { settled: false }).entries.flatMap((entry) =>
        entry.tools.flatMap((block) => (block.kind === "activity" ? [block.summary] : [])),
      );
    assert.deepEqual(
      summaryFor([
        {
          role: "assistant",
          tool_calls: [
            { name: "read", args: { path: "a.ts" }, preview: "a" },
            { name: "web_search", args: { query: "Quiet" }, preview: [] },
            { name: "bash", args: { command: "bun test" }, preview: "pass" },
            { name: "bash", args: { command: "bun lint" }, preview: "pass" },
          ],
        },
      ]),
      ["Explored 2 files, ran 2 commands"],
    );
    assert.deepEqual(
      summaryFor([
        {
          role: "assistant",
          tool_calls: [
            { name: "read", args: { path: "a.ts" }, preview: "a" },
            { name: "bash", args: { command: "bun test" } },
          ],
        },
      ]),
      ["Explored a.ts, running bun test"],
    );
  });

  test("formats readable envelopes and explicit failures", () => {
    const [call] = normalizeToolCalls([
      {
        id: "call-2",
        name: "lookup",
        args: { z: [1, true], a: { path: "/tmp" } },
        preview: '{"result":[{"text":"first"},{"text":"second"}]}',
        is_error: true,
      },
    ]);
    assert.ok(call);
    assert.equal(call.failed, true);
    assert.equal(toolStatusDetail(call), "Failed");
    assert.deepEqual(toolArgumentRows(call.args), [
      { key: "a", value: "path: /tmp" },
      { key: "z", value: "- 1\n- true" },
    ]);
    assert.equal(toolResultDisplay(call)?.text, "first\nsecond");
  });

  test("preserves transport and structured result failures", () => {
    const calls = normalizeToolCalls([
      { name: "read", is_error: true, preview: { success: true } },
      { name: "read", preview: { success: false } },
      { name: "read", preview: { ok: false } },
      { name: "read", preview: { error: "denied" } },
      { name: "read", preview: { status: "failed" } },
      { name: "read", preview: { success: true } },
    ]);
    assert.deepEqual(
      calls.map((call) => call.failed),
      [true, true, true, true, true, false],
    );
  });

  test("treats persisted preview snapshots as complete", () => {
    const [call] = normalizeToolCalls([
      { name: "bash", args: { command: "pwd" }, preview: "/workspace", duration: 0.2 },
    ]);
    assert.ok(call);
    assert.equal(call.completed, true);
    assert.equal(toolStatusDetail(call), "Completed in 0.2s");
  });

  test("an ask_user call whose arguments are an ask is an ask; any other is an activity", () => {
    const [ask] = normalizeToolCalls([
      {
        name: "ask_user",
        tid: "call-ask",
        args: { message: "Which week?", choices: ["Next week", "The week after"] },
      },
    ]);
    assert.ok(ask);
    assert.equal(toolRenderKind(ask), "ask");
    const [legacy] = normalizeToolCalls([
      { name: "ask_user", tid: "call-old", args: { questions: [{ question: "Which week?" }] } },
    ]);
    assert.ok(legacy);
    assert.equal(toolRenderKind(legacy), "activity");
  });
});

describe("reopening tool-heavy transcripts", () => {
  test("keeps decoded results correct when a tool completion changes", () => {
    const project = (preview: string) =>
      projectQuietTranscript(
        [{ role: "assistant", tool_calls: [{ name: "bash", tid: "call-1", preview }] }],
        { settled: true },
      ).entries[0]?.tools;
    const success = JSON.stringify({ output: "Ready", exit_code: 0 });
    const failure = JSON.stringify({ error: "Unavailable", exit_code: 1 });
    const initial = project(success);
    assert.deepEqual(project(success), initial);
    assert.notDeepEqual(project(failure), initial);
    assert.deepEqual(project(success), initial);
  });

  test("preserves nested results after other conversations evict cached decodings", () => {
    const call = {
      name: "bash",
      completed: true,
      failed: false,
      preview: JSON.stringify(JSON.stringify({ output: "First result", exit_code: 0 })),
    };
    const initial = toolResultDisplay(call);
    assert.equal(initial?.text, "First result");
    for (let index = 0; index < 300; index += 1) {
      assert.equal(
        toolResultDisplay({ ...call, preview: JSON.stringify({ output: `Result ${index}` }) })
          ?.text,
        `Result ${index}`,
      );
    }
    assert.deepEqual(toolResultDisplay(call), initial);
  });
});

test("policy decisions share the ordered tool stream and preserve expanded details", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: 'Policy approved: Allow bash\n{"command":"first"}' },
    { role: "assistant", tool_calls: [{ name: "bash", id: "first", args: { command: "first" } }] },
    { role: "tool", tool_call_id: "first", content: "first result" },
    { role: "system", content: 'Policy denied: Allow browser open\n{"url":"https://example.com"}' },
    {
      role: "assistant",
      tool_calls: [{ name: "read", id: "second", args: { path: "notes.txt" } }],
    },
    { role: "tool", tool_call_id: "second", content: "second result" },
    { role: "system", content: "Approval requested: Needs your decision" },
  ];
  const projection = projectQuietTranscript(messages, { settled: true });
  const views = projection.entries.flatMap((entry) =>
    entry.tools.flatMap((block) => (block.kind === "activity" ? block.views : [])),
  );
  assert.deepEqual(
    views.map((view) => view.call.name),
    ["policy_approved", "bash", "policy_denied", "read"],
  );
  assert.equal(views[0]?.call.preview, '{"command":"first"}');
  assert.equal(views[1]?.call.preview, "first result");
  assert.equal(views[2]?.status, "error");
  assert.equal(views[3]?.call.preview, "second result");
  assert.equal(projection.entries.filter((entry) => entry.message.role === "system").length, 1);
  assert.equal(messages[0]?.role, "system");
});

test("policy decisions carry the approval id from the message origin", () => {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: 'Policy approved: Allow bash\n{"command":"ls"}',
      authorship: {
        actor: "agent",
        certainty: "declared",
        label: "Quiet",
        trigger: "internal_event",
        trigger_id: "approval-1",
      },
    },
    { role: "system", content: "Policy denied: Allow browser open\n{}" },
  ];
  const projection = projectQuietTranscript(messages, { settled: true });
  const calls = projection.entries.flatMap((entry) =>
    entry.tools.flatMap((block) => (block.kind === "activity" ? block.views : [])),
  );
  assert.deepEqual(calls[0]?.call.args, { title: "Allow bash", approvalId: "approval-1" });
  assert.deepEqual(calls[1]?.call.args, { title: "Allow browser open" });
});

test("a relaxed-smart denial that notified the owner reads differently from an ordinary denial", () => {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: "Policy denied: Send the email\nSending to an unrecognized recipient.",
      authorship: {
        actor: "agent",
        certainty: "declared",
        label: "Quiet",
        trigger: "internal_event",
        trigger_id: "approval-2",
      },
      approval_policy: { disposition: "notify", escalation: "notify", reason: "Unusual target." },
    },
    { role: "system", content: "Policy denied: Delete the file\nThis needs your decision." },
  ];
  const projection = projectQuietTranscript(messages, { settled: true });
  const views = projection.entries.flatMap((entry) =>
    entry.tools.flatMap((block) => (block.kind === "activity" ? block.views : [])),
  );
  assert.equal(views[0]?.title, "Needed you, told afterwards: Send the email");
  assert.deepEqual(views[0]?.call.args, {
    title: "Send the email",
    approvalId: "approval-2",
    notified: true,
    reason: "Unusual target.",
  });
  assert.equal(views[1]?.title, "Policy denied: Delete the file");
});

test("grouped activity does not leave empty rows in transcript pages", () => {
  const messages: ChatMessage[] = [
    { role: "user", content: "Run checks" },
    ...Array.from({ length: 65 }, (_, index): ChatMessage => ({
      role: "assistant",
      tool_calls: [{ name: "bash", id: `call-${index}`, status: "completed" }],
    })),
    { role: "assistant", content: "Done" },
  ];
  const projection = projectQuietTranscript(messages, { settled: true });
  assert.equal(projection.entries.length, 3);
  assert.deepEqual(
    projection.entries.map((entry) => entry.rawIndex),
    [0, 1, 66],
  );
  const activity = projection.entries[1]?.tools[0];
  assert.equal(activity?.kind === "activity" ? activity.views.length : 0, 65);
});

test("grouped activity preserves messages with independent visible content", () => {
  const messages: ChatMessage[] = [
    { role: "assistant", tool_calls: [{ name: "bash" }] },
    { role: "assistant", content: "Still working", tool_calls: [{ name: "bash" }] },
    {
      role: "assistant",
      reactions: [{ emoji: "👍", author: "human" }],
      tool_calls: [{ name: "bash" }],
    },
  ];
  const projection = projectQuietTranscript(messages, { settled: true });
  assert.equal(projection.entries.length, 3);
  assert.equal(projection.entries[1]?.message.content, "Still working");
  assert.equal(projection.entries[2]?.message.reactions?.length, 1);
});

test("ungrouped transcript keeps activity cells bounded and matches results across approvals", () => {
  const messages: ChatMessage[] = Array.from({ length: 80 }, (_, index) => [
    { role: "assistant", tool_calls: [{ name: "bash", id: `call-${index}` }] },
    { role: "system", content: `Policy approved: Allow bash\ncommand ${index}` },
    { role: "tool", tool_call_id: `call-${index}`, content: `result ${index}` },
  ]).flat();
  const projection = projectQuietTranscript(messages, { settled: true, groupActivities: false });
  assert.equal(projection.entries.length, 160);
  for (const [index, entry] of projection.entries.entries()) {
    const block = entry.tools[0];
    assert.equal(block?.kind, "activity");
    if (block?.kind !== "activity") throw new Error("Missing activity");
    assert.equal(block.views.length, 1);
    assert.equal(
      block.views[0]?.call.preview,
      index % 2 ? `command ${Math.floor(index / 2)}` : `result ${index / 2}`,
    );
  }
});

test("ungrouped transcript pairs legacy results without identifiers", () => {
  const projection = projectQuietTranscript(
    [
      { role: "assistant", tool_calls: [{ name: "bash" }] },
      { role: "system", content: "Policy approved: Allow bash" },
      { role: "tool", content: "first result" },
      { role: "assistant", tool_calls: [{ name: "bash" }] },
      { role: "tool", content: "second result" },
    ],
    { settled: true, groupActivities: false },
  );
  const calls = projection.entries.flatMap((entry) =>
    entry.tools.flatMap((block) =>
      block.kind === "activity" ? block.views.map((view) => view.call) : [],
    ),
  );
  assert.deepEqual(
    calls.filter((call) => call.name === "bash").map((call) => call.preview),
    ["first result", "second result"],
  );
});

test("hiding automatic approval notices preserves requests, denials, results, and raw positions", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "Policy approved: Allow bash" },
    { role: "assistant", tool_calls: [{ name: "bash", id: "run" }] },
    { role: "tool", tool_call_id: "run", content: "output" },
    { role: "system", content: "Approval requested: Needs your decision" },
    { role: "system", content: "Policy denied: Restricted action" },
  ];
  const projection = projectQuietTranscript(messages, {
    settled: true,
    groupActivities: false,
    showPolicyApprovals: false,
  });
  assert.deepEqual(
    projection.entries.map((entry) => entry.rawIndex),
    [1, 3, 4],
  );
  const calls = projection.entries.flatMap((entry) =>
    entry.tools.flatMap((block) =>
      block.kind === "activity" ? block.views.map((view) => view.call) : [],
    ),
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ["bash", "policy_denied"],
  );
  assert.equal(calls[0]?.preview, "output");
  assert.equal(projection.entries[1]?.message.content, "Approval requested: Needs your decision");
});

test("a settled memory or skill write reads as what happened, not as a policy decision", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: 'Memory updated: Allow memory_update\n{"document":"MEMORY.md"}' },
    { role: "system", content: 'Skill saved: Allow skill_manage\n{"name":"weekly-review"}' },
  ];
  const projection = projectQuietTranscript(messages, { settled: true });
  const views = projection.entries.flatMap((entry) =>
    entry.tools.flatMap((block) => (block.kind === "activity" ? block.views : [])),
  );
  assert.deepEqual(
    views.map((view) => view.call.name),
    ["memory_updated", "skill_saved"],
  );
  assert.equal(views[0]?.title, "Memory updated: Allow memory_update");
  assert.equal(views[1]?.title, "Skill saved: Allow skill_manage");
  assert.equal(views[0]?.status, "success");
  // The raw input stays reachable, the same as any other settled decision.
  assert.equal(views[0]?.call.preview, '{"document":"MEMORY.md"}');
});

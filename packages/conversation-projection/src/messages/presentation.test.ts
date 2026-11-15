import { projectQuietMessageAuthorship } from "../snapshot/authorship";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  interAgentReplySender,
  messageReferenceSegments,
  runFailureNotice,
  systemNoticeLine,
  userMessagePresentation,
} from "./presentation";

describe("Shared message presentation", () => {
  test("browser control return stays an in-thread event with declared Quiet authorship", () => {
    const text = "Observe the returned tab and continue the current task.";
    const authorship = projectQuietMessageAuthorship({
      id: "browser-resume:receipt:prompt",
      threadId: "thread",
      runId: "run",
      role: "user",
      kind: "text",
      content: text,
      attachments: [],
      createdAt: 1,
      origin: {
        actor: "quiet",
        trigger: "internal",
        triggerId: "browser-resume:receipt",
        label: "Browser control returned",
      },
    });
    assert.equal(authorship?.actor, "quiet");
    assert.deepEqual(userMessagePresentation(text, authorship), {
      kind: "process",
      headline: "Browser control returned",
      detail: text,
    });
    assert.deepEqual(userMessagePresentation(text, { ...authorship!, trigger_id: undefined }), {
      kind: "process",
      headline: "Browser control returned",
      detail: text,
    });
    assert.deepEqual(userMessagePresentation(text), { kind: "human" });
  });

  test("a declined connect offer stays invisible, other labelled answers read as compact events", () => {
    const declined = projectQuietMessageAuthorship({
      id: "clarification:q-1:response",
      threadId: "thread",
      role: "user",
      kind: "text",
      content: "I chose not to connect Linear now.",
      attachments: [],
      createdAt: 1,
      origin: {
        actor: "human",
        trigger: "composer",
        triggerId: "q-1",
        label: "Declined connecting Linear",
      },
    });
    assert.deepEqual(userMessagePresentation("I chose not to connect Linear now.", declined), {
      kind: "hidden",
    });
    const skipped = projectQuietMessageAuthorship({
      id: "clarification:q-2:response",
      threadId: "thread",
      role: "user",
      kind: "text",
      content: "I skipped that question.",
      attachments: [],
      createdAt: 1,
      origin: {
        actor: "human",
        trigger: "composer",
        triggerId: "q-2",
        label: "Skipped answering",
      },
    });
    assert.deepEqual(userMessagePresentation("I skipped that question.", skipped), {
      kind: "process",
      headline: "Skipped answering",
      detail: "I skipped that question.",
    });
    assert.deepEqual(
      userMessagePresentation("Vienna", { ...declined!, trigger_label: undefined }),
      { kind: "human" },
    );
  });

  test("recognizes injected process and agent events that use the user role", () => {
    assert.deepEqual(
      userMessagePresentation("[IMPORTANT: Background process build finished\n42 tests passed]"),
      { kind: "process", headline: "Background process build finished", detail: "42 tests passed" },
    );
    assert.deepEqual(userMessagePresentation("Message from 🤖 Reviewer (@reviewer): Looks good"), {
      kind: "agent",
      sender: "Reviewer",
      body: "Looks good",
    });
    assert.deepEqual(userMessagePresentation("Actual human prompt"), { kind: "human" });
  });

  test("uses durable origin metadata to distinguish Quiet from a human user", () => {
    const authorship = {
      actor: "quiet",
      certainty: "declared",
      label: "Quiet",
      trigger: "cron",
      trigger_id: "job-1",
      trigger_label: "competitor-news-monitor",
    } as const;
    assert.deepEqual(userMessagePresentation("Check competitor releases", authorship), {
      body: "Check competitor releases",
      kind: "quiet",
      sender: "Quiet",
      triggerLabel: "competitor-news-monitor",
    });
  });

  test("collapses only the assistant reply paired with an injected agent message", () => {
    const messages = [
      { role: "user", content: "Message from 🤖 reviewer: Please check this" },
      { role: "system", content: "background agent work finished" },
      { role: "assistant", content: "Looks good" },
      { role: "assistant", content: "Ordinary follow-up" },
    ];
    assert.equal(interAgentReplySender(messages, 2), "reviewer");
    assert.equal(interAgentReplySender(messages, 3), undefined);
    assert.equal(
      interAgentReplySender(
        [
          { role: "user", content: "Please check this" },
          { role: "assistant", content: "Looks good" },
        ],
        1,
      ),
      undefined,
    );
  });

  test("parses Desktop reference directives without breaking quoted paths", () => {
    assert.deepEqual(
      messageReferenceSegments(
        "Read @file:`/Users/me/Application Support/note.md`, then @url:`https://example.com/a b`.",
      ),
      [
        { kind: "text", text: "Read " },
        {
          kind: "reference",
          referenceKind: "file",
          value: "/Users/me/Application Support/note.md",
        },
        { kind: "text", text: ", then " },
        { kind: "reference", referenceKind: "url", value: "https://example.com/a b" },
        { kind: "text", text: "." },
      ],
    );
  });

  test("run failures read as a short notice even when a provider sent an error page", () => {
    const page = `The response failed: 500 <!doctype html><html><head><script>${"x".repeat(5000)}</script></html>`;
    assert.equal(
      runFailureNotice({ role: "system", content: page }),
      "The response failed: the model provider answered 500 with an error page.",
    );
    assert.equal(
      runFailureNotice({ role: "system", content: "Usage limit reached.", is_error: true }),
      "Usage limit reached.",
    );
    assert.equal(runFailureNotice({ role: "system", content: "model changed" }), undefined);
  });

  test("Quiet's notices about its own work read as a short system line that opens to the rest", () => {
    assert.deepEqual(
      systemNoticeLine(
        'anthropic/claude-haiku-5-5 kept failing, so this continues on openai-codex/gpt-6.1-sol. The response failed: 401 {"type":"error"}',
      ),
      {
        kind: "fallback",
        label: "Switched to openai-codex/gpt-6.1-sol",
        detail:
          'anthropic/claude-haiku-5-5 kept failing.\n\nThe response failed: 401 {"type":"error"}',
      },
    );
    assert.deepEqual(systemNoticeLine("The response failed: overloaded", true), {
      kind: "failure",
      label: "Response failed",
      detail: "Overloaded",
    });
    assert.deepEqual(systemNoticeLine("steer:Use the window seat"), {
      kind: "steer",
      label: "Steered",
      detail: "Use the window seat",
    });
    assert.deepEqual(systemNoticeLine("slash:/model\nSwitched to Flash"), {
      kind: "command",
      label: "/model",
      detail: "Switched to Flash",
    });
    assert.deepEqual(systemNoticeLine("Goal set."), { kind: "notice", label: "Goal set." });
    const long =
      "The browser closed before the page loaded. Quiet will open it again on the next step.";
    assert.deepEqual(systemNoticeLine(long), {
      kind: "notice",
      label: "The browser closed before the page loaded.",
      detail: long,
    });
  });
});

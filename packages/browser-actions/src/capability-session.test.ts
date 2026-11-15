import assert from "node:assert/strict";
import { test } from "node:test";
import { browserTools, type BrowserResult } from "@quietlabs/browser-contract";
import { openCapabilitySession } from "./capability-session";

test("an uncertain host result never becomes recoverable even if it carries a stale error code", async () => {
  const observation = {
    id: "observed",
    url: "https://example.test/",
    title: "Form",
    text: '- button "Save" [ref=e1]',
    elements: [],
  };
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name) {
        if (name === "browser_act") return { status: "uncertain", failureCode: "stale_target" };
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        return { status: "succeeded", tab: "tab", observation };
      },
    },
  });
  const result = await session.act({ type: "click", ref: "e1" });
  assert.equal(result.ok, false);
  assert.equal(result.recovery, undefined);
});

test("handing the tab to the owner names the tab and keeps the page the reason describes", async () => {
  const observation = {
    id: "observed",
    url: "https://tracking.example/",
    title: "Track a parcel",
    text: '- checkbox "I\'m not a robot" [ref=k1:f2e1]',
    elements: [],
  };
  const calls: { name: string; input: unknown }[] = [];
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name, input) {
        calls.push({ name, input });
        if (name === "browser_handoff")
          return { status: "needs_owner", tab: "k1", message: "Owner control was requested." };
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        return { status: "succeeded", tab: "k1", observation };
      },
    },
  });
  const result = await session.act({ type: "handoff", reason: "A reCAPTCHA checkbox" });
  assert.deepEqual(
    calls.filter((call) => call.name === "browser_handoff"),
    [{ name: "browser_handoff", input: { tab: "k1", reason: "A reCAPTCHA checkbox" } }],
  );
  assert.equal(calls.filter((call) => call.name === "browser_open").length, 1);
  assert.equal(result.ok, false);
  assert.match(result.snapshot.text, /not a robot/);
});

test("the page a task opens keeps its screenshot on the first action's result, once", async () => {
  const observation = {
    id: "observed",
    url: "https://example.test/checkout",
    title: "Checkout",
    text: '- button "Pay" [ref=e1]',
    elements: [],
  };
  const milestone = {
    artifactId: "3f1d6c2a-8b4e-4f5a-9c7d-2e1f0a9b8c7d",
    tab: "k1",
    title: "Checkout",
    url: observation.url,
    capturedAt: 1,
  };
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name) {
        if (name === "browser_open")
          return { status: "succeeded", tab: "k1", observation, milestone };
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        return { status: "succeeded", tab: "k1", observation };
      },
    },
  });
  const first = await session.act({ type: "navigate", url: observation.url });
  assert.deepEqual(first.browser?.milestone, milestone);
  const second = await session.act({ type: "click", ref: "e1" });
  assert.equal(second.browser?.milestone, undefined);
});

const evidence = {
  recording: {
    artifactId: "0b9c3d1e-6a7f-4c2b-8e5d-1f2a3b4c5d6e",
    name: "browser-recording-tab-1.mp4",
    mediaType: "video/mp4",
    size: 4096,
  },
  networkLog: {
    artifactId: "7e8f9a0b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
    name: "browser-network-tab-1.har",
    mediaType: "application/json",
    size: 512,
  },
};
const savedArtifacts = [
  {
    ...evidence.networkLog,
    id: evidence.networkLog.artifactId,
    evidence: "network-log" as const,
  },
  { ...evidence.recording, id: evidence.recording.artifactId, evidence: "recording" as const },
] satisfies BrowserResult["artifacts"];

/** A session whose browser_act or browser_batch returns `failure`, with a page that reads the same. */
async function sessionWith(failure: BrowserResult, name: "browser_act" | "browser_batch") {
  const observation = {
    id: "observed",
    url: "https://example.test/",
    title: "Form",
    text: '- textbox "Name" [ref=e1]\n- button "Save" [ref=e2]',
    elements: [],
  };
  return openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(called) {
        if (called === name) return failure;
        if (called === "browser_tabs") return { status: "succeeded", tabs: [] };
        return { status: "succeeded", tab: "tab", observation };
      },
    },
  });
}

test("a failed act carries the saved evidence in its browser envelope", async () => {
  const session = await sessionWith(
    {
      status: "failed",
      tab: "tab",
      message: "The click did not land.",
      artifacts: savedArtifacts,
    },
    "browser_act",
  );
  const result = await session.act({ type: "click", ref: "e2" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.browser, evidence);
});

test("an uncertain act carries the saved evidence in its browser envelope", async () => {
  const session = await sessionWith(
    { status: "uncertain", tab: "tab", artifacts: savedArtifacts },
    "browser_act",
  );
  const result = await session.act({ type: "click", ref: "e2" });
  assert.deepEqual(result.browser, evidence);
});

test("a batch step (type with submit) carries the saved evidence in its browser envelope", async () => {
  const session = await sessionWith(
    { status: "failed", tab: "tab", message: "Enter failed.", artifacts: savedArtifacts },
    "browser_batch",
  );
  const result = await session.act({ type: "type", ref: "e1", text: "Ada", submit: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.browser, evidence);
});

test("an act without evidence has no browser envelope", async () => {
  const session = await sessionWith({ status: "succeeded", tab: "tab" }, "browser_act");
  const result = await session.act({ type: "click", ref: "e2" });
  assert.equal(result.browser, undefined);
});

test("a handoff to the owner carries the evidence saved when the handoff began", async () => {
  const observation = {
    id: "observed",
    url: "https://tracking.example/",
    title: "Track a parcel",
    text: '- checkbox "I\'m not a robot" [ref=k1:f2e1]',
    elements: [],
  };
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name) {
        if (name === "browser_handoff")
          return {
            status: "needs_owner",
            tab: "k1",
            message: "Owner control was requested.",
            artifacts: savedArtifacts,
          };
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        return { status: "succeeded", tab: "k1", observation };
      },
    },
  });
  const result = await session.act({ type: "handoff", reason: "A reCAPTCHA checkbox" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.browser, evidence);
});

test("a current reading needs no baseline from before the session", async () => {
  for (const text of ['- button "Save" [ref=live-ref]', ""]) {
    const session = await openCapabilitySession({
      start: { tab: "owned" },
      capability: {
        async execute(name, input) {
          if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
          if (name === "browser_observe" && browserTools.browser_observe.schema.parse(input).full)
            throw new Error("Recovery request failed");
          return {
            status: "succeeded",
            tab: "owned",
            observation: {
              id: "current",
              url: "https://example.test/",
              title: "Form",
              text,
              textUnchangedFrom: "before-session",
              elements: text ? [{ ref: "live-ref", role: "button", name: "Save" }] : [],
            },
          };
        },
      },
    });
    assert.equal(session.latest()?.full, text);
    assert.equal((await session.snapshot()).text, text);
  }
});

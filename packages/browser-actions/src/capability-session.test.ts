import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browserTools,
  type BrowserResult,
  type BrowserToolName,
} from "@quietlabs/browser-contract";
import { openCapabilitySession } from "./capability-session";
import { renderActResult } from "./page";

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

/** A capability that records every call and answers with `observation`, plus a screenshot. */
function recordingCapability(observation: {
  id: string;
  url: string;
  title: string;
  text: string;
  elements: [];
  dialog?: { id: string; type: string; message: string; defaultValue: string };
}) {
  const calls: { name: string; input: unknown }[] = [];
  return {
    calls,
    capability: {
      async execute(name: BrowserToolName, input: unknown): Promise<BrowserResult> {
        calls.push({ name, input });
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        const screenshot =
          name === "browser_observe" && (input as { screenshot?: boolean }).screenshot
            ? { id: "shot-2", mimeType: "image/jpeg" as const, data: "AAAA", width: 10, height: 10 }
            : undefined;
        return {
          status: "succeeded",
          tab: "k1",
          observation: screenshot ? { ...observation, screenshot } : observation,
        };
      },
    },
  };
}

test("a click at a point names the newest screenshot, and is refused before any", async () => {
  const page = {
    id: "o",
    url: "https://example.test/",
    title: "Canvas",
    text: "",
    elements: [] as [],
  };
  const { calls, capability } = recordingCapability(page);
  const session = await openCapabilitySession({ start: { url: page.url }, capability });
  const before = await session.act({ type: "click_at", x: 5, y: 6 });
  assert.equal(before.ok, false);
  assert.match(before.message!, /screenshot first/u);
  const shot = await session.screenshot();
  assert.equal(shot.id, "shot-2");
  await session.act({ type: "click_at", x: 5, y: 6 });
  assert.deepEqual(calls.findLast((call) => call.name === "browser_act")?.input, {
    tab: "k1",
    action: { type: "visual_click", screenshot: "shot-2", x: 5, y: 6 },
  });
});

test("a dialog the page shows is in the snapshot and answered by its observed id", async () => {
  const page = {
    id: "o",
    url: "https://example.test/",
    title: "Form",
    text: '- button "Submit request" [ref=e1]',
    elements: [] as [],
    dialog: { id: "d-7", type: "confirm", message: "Send the request?", defaultValue: "" },
  };
  const { calls, capability } = recordingCapability(page);
  const session = await openCapabilitySession({ start: { url: page.url }, capability });
  assert.deepEqual(session.latest()?.dialog, { type: "confirm", message: "Send the request?" });
  await session.act({ type: "dialog", accept: true });
  assert.deepEqual(calls.findLast((call) => call.name === "browser_act")?.input, {
    tab: "k1",
    action: { type: "dialog", dialog: "d-7", accept: true },
  });
});

test("scrolling with a ref scrolls inside that element, as far as asked", async () => {
  const page = {
    id: "o",
    url: "https://example.test/",
    title: "List",
    text: "",
    elements: [] as [],
  };
  const { calls, capability } = recordingCapability(page);
  const session = await openCapabilitySession({ start: { url: page.url }, capability });
  await session.act({ type: "scroll", direction: "down", ref: "k1:e4" });
  assert.deepEqual(calls.findLast((call) => call.name === "browser_act")?.input, {
    tab: "k1",
    action: { type: "scroll", direction: "down", pixels: 800, target: "k1:e4" },
  });
  await session.act({ type: "scroll", direction: "up", ref: "k1:e4", pixels: 240 });
  assert.deepEqual(calls.findLast((call) => call.name === "browser_act")?.input, {
    tab: "k1",
    action: { type: "scroll", direction: "up", pixels: 240, target: "k1:e4" },
  });
});

test("an action's result leads with what it changed and shows the part it changed", async () => {
  const opened = {
    id: "opened",
    url: "https://shop.example/tv",
    title: "TV",
    text: '- link "Skip to content" [ref=k1:e1]',
    elements: [],
  };
  const session = await openCapabilitySession({
    start: { url: opened.url },
    capability: {
      async execute(name) {
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        if (name === "browser_act")
          return {
            status: "succeeded",
            tab: "k1",
            observation: {
              ...opened,
              id: "after",
              text: '- region "Reviews" [ref=k1:e3]:\n  - button "Sort Most helpful" [ref=k1:e4]',
              page: 2,
              effect: {
                kind: "changed",
                changed:
                  '- region "Reviews" [ref=k1:e3]:\n  - button "Sort Most helpful" [ref=k1:e4]',
                removed: ['- button "Sort Relevance" [ref=k1:e4]'],
              },
            },
          };
        return { status: "succeeded", tab: "k1", observation: opened };
      },
    },
  });
  const result = await session.act({ type: "click", ref: "k1:e4" });
  const text = renderActResult(result);
  assert.match(
    text,
    /^Done\.\nChanged on the page:\n- region "Reviews" \[ref=k1:e3\]:\n {2}- button "Sort Most helpful" \[ref=k1:e4\]\nGone from the page:\n {2}- button "Sort Relevance"/,
  );
  assert.match(text, /--- page snapshot ---\n\[Part 2 of the page\]\n- region "Reviews"/);
  // A step that does nothing reuses the page without the earlier action's effect.
  const again = await session.act({ type: "tab", index: 5 });
  assert.equal(again.snapshot.effect, undefined);
});

test("editing shortcuts use the platform modifier while other Control chords stay literal", async () => {
  const page = { id: "o1", url: "https://example.test/", title: "Form", text: "", elements: [] };
  const keys: string[] = [];
  const session = await openCapabilitySession({
    start: { url: page.url },
    capability: {
      async execute(name, input) {
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        if (name === "browser_act") keys.push((input as { action: { key: string } }).action.key);
        return { status: "succeeded", tab: "k1", observation: page };
      },
    },
  });
  for (const key of [
    "Control+a",
    "Control+c",
    "Control+v",
    "Control+x",
    "Control+z",
    "Control+Shift+Z",
    "Control+y",
    "Shift+Control+a",
    "Control+ArrowLeft",
    "Alt+Control+a",
    "Meta+a",
    "Enter",
  ])
    await session.act({ type: "press", key });
  assert.deepEqual(keys, [
    "ControlOrMeta+a",
    "ControlOrMeta+c",
    "ControlOrMeta+v",
    "ControlOrMeta+x",
    "ControlOrMeta+z",
    "ControlOrMeta+Shift+Z",
    "ControlOrMeta+y",
    "Shift+ControlOrMeta+a",
    "Control+ArrowLeft",
    "Alt+Control+a",
    "Meta+a",
    "Enter",
  ]);
});

test("a requested ten-second wait lasts ten seconds", { timeout: 15_000 }, async () => {
  const session = await sessionWith({ status: "succeeded" }, "browser_act");
  const started = performance.now();
  const result = await session.act({ type: "wait", seconds: 10 });
  assert.ok(performance.now() - started >= 9_500);
  assert.equal(result.ok, true);
});

test("check always sends the desired state even when the last snapshot says checked", async () => {
  const observation = {
    id: "observed",
    url: "https://example.test/",
    title: "Filters",
    text: '- checkbox "Climate Controlled" [checked] [ref=e1]',
    elements: [],
  };
  const calls: unknown[] = [];
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name, input) {
        if (name === "browser_act") calls.push(input);
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        return { status: "succeeded", tab: "tab", observation };
      },
    },
  });
  await session.act({ type: "check", ref: "e1", checked: true });
  await session.act({ type: "check", ref: "found-elsewhere", checked: false });
  assert.deepEqual(calls, [
    { tab: "tab", action: { type: "check", target: "e1", checked: true } },
    { tab: "tab", action: { type: "check", target: "found-elsewhere", checked: false } },
  ]);
});

test("following a popup keeps the host's successful action message", async () => {
  const observation = {
    id: "observed",
    url: "https://example.test/",
    title: "Details",
    text: '- heading "Details"',
    elements: [],
  };
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name) {
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        return {
          status: "succeeded",
          tab: name === "browser_act" ? "popup" : "tab",
          observation,
          ...(name === "browser_act" ? { message: "Opened and followed the new tab." } : {}),
        };
      },
    },
  });
  const result = await session.act({ type: "click", ref: "e1" });
  assert.equal(result.ok, true);
  assert.match(result.message!, /followed the new tab/);
  assert.match(renderActResult(result), /^Done\. Opened and followed the new tab\./);
});

test("rich waits and chooser uploads reach the service and scroll facts reach the agent", async () => {
  const calls: unknown[] = [];
  const observation = {
    id: "observed",
    url: "https://example.test/",
    title: "Page",
    text: "Page",
    elements: [],
  };
  const session = await openCapabilitySession({
    start: { url: observation.url },
    capability: {
      async execute(name, input) {
        if (name === "browser_tabs") return { status: "succeeded", tabs: [] };
        if (name === "browser_act") calls.push(input);
        return {
          status: "succeeded",
          tab: "tab",
          observation,
          httpStatus: 403,
          challenge: "interactive",
          scroll:
            name === "browser_act"
              ? { scrollY: 400, scrollHeight: 1000, viewportHeight: 600, atBottom: true }
              : undefined,
        };
      },
    },
  });
  assert.match((await session.snapshot()).text, /HTTP 403; challenge: interactive/);
  await session.act({ type: "wait", ref: "k1:e4", state: "enabled", timeoutMs: 100 });
  await session.act({ type: "wait", text: "Loading", gone: true });
  await session.act({ type: "wait", url: "**/done" });
  await session.act({ type: "wait", settle: true });
  await session.act({ type: "upload", ref: "k1:e4", artifact: "artifact-id" });
  assert.deepEqual(calls, [
    { tab: "tab", action: { type: "wait", target: "k1:e4", state: "enabled", timeoutMs: 100 } },
    { tab: "tab", action: { type: "wait", text: "Loading", gone: true, target: undefined } },
    { tab: "tab", action: { type: "wait", url: "**/done", target: undefined } },
    { tab: "tab", action: { type: "wait", settle: true, target: undefined } },
    { tab: "tab", action: { type: "upload", target: "k1:e4", artifact: "artifact-id" } },
  ]);
  const scroll = await session.act({ type: "scroll", direction: "down" });
  assert.match(scroll.message!, /"atBottom":true/);
});

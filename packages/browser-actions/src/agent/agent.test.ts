import assert from "node:assert/strict";
import { test } from "node:test";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type AssistantMessage,
  type JsonObject,
} from "@earendil-works/pi-ai";
import { resolveNamed } from "@quietlabs/browser-contract";
import type {
  BrowserCapability,
  BrowserInput,
  BrowserObservation,
  BrowserResult,
  BrowserToolName,
} from "@quietlabs/browser-contract";
import type { PageChecks } from "../page-checks";
import { createBrowserAgent, type BrowserAgentModel, type BrowserAgentOptions } from "./agent";
import type { PageOpen } from "./page-session";
import { realtimeDecision } from "./realtime";
import { systemPrompt } from "./prompt";
import type { BrowserAgentEvent } from "./tools";

/**
 * A shop of two pages behind a fake capability: the start page, with a detail link, a reference
 * field and a submit button, and the detail page. Submitting records the reference and shows a
 * receipt; the confirm button opens a native dialog first.
 */
function shop(extraControls: string[] = []) {
  const calls: { name: BrowserToolName; input: Record<string, unknown> }[] = [];
  const submissions: string[] = [];
  let url = "https://shop.test/";
  let reference = "";
  let receipt = "";
  let dialog: BrowserObservation["dialog"];
  let observed = 0;
  const observation = (): BrowserObservation => ({
    id: `o${++observed}`,
    url,
    title: url.endsWith("/detail") ? "Detail" : "Shop",
    text: url.endsWith("/detail")
      ? '- heading "Blue kettle" [ref=k1:e1]\n- paragraph [ref=k1:e2]: Price 24 EUR'
      : [
          '- link "Blue kettle" [ref=k1:e1]',
          `- textbox "Reference" [ref=k1:e2]${reference ? `: ${reference}` : ""}`,
          "- generic [ref=k1:e6]",
          '- button "Submit order" [ref=k1:e3]',
          '- button "Confirm order" [ref=k1:e4]',
          '- button "Show more" [ref=k1:e8]',
          ...extraControls,
          ...(receipt ? [`- status [ref=k1:e5]: Receipt: ${receipt}`] : []),
        ].join("\n"),
    elements: [],
    ...(dialog ? { dialog } : {}),
  });
  const submit = () => {
    submissions.push(reference);
    receipt = `R-${submissions.length}`;
  };
  const capability: BrowserCapability = {
    async execute(name, input): Promise<BrowserResult> {
      calls.push({ name, input: input as Record<string, unknown> });
      const given = input as Record<string, unknown>;
      if (name === "browser_tabs")
        return {
          status: "succeeded",
          tabs: [
            { id: "k1", identity: "temporary", url, title: "Shop", control: "agent", active: true },
          ],
        };
      if (name === "browser_open") {
        url = String(given.url);
        return { status: "succeeded", tab: "k1", observation: observation() };
      }
      if (name === "browser_observe") {
        // The page's "Submit order" button spans the top of the screenshot, a link below it.
        const at = given.at as { screenshot: string; x: number; y: number } | undefined;
        if (at) {
          const element =
            at.y < 50
              ? { ref: "k1:e3", role: "button", name: "Submit order" }
              : at.y < 100
                ? { ref: "k1:e1", role: "link", name: "Blue kettle" }
                : at.y < 150
                  ? { ref: "k1:e8", role: "button", name: "Show more" }
                  : undefined;
          return {
            status: "succeeded",
            tab: "k1",
            observation: { ...observation(), elements: element ? [element] : [] },
          };
        }
        if (given.search)
          return {
            status: "succeeded",
            tab: "k1",
            observation: {
              ...observation(),
              // "Done" is a control below the part of the page a snapshot shows.
              text:
                given.search === "Done"
                  ? '- button "Done" [ref=k1:e9]'
                  : `- paragraph [ref=k1:e2]: found ${String(given.search)}`,
            },
          };
        const result = { status: "succeeded" as const, tab: "k1", observation: observation() };
        if (given.screenshot)
          result.observation.screenshot = {
            id: "shot-1",
            mimeType: "image/jpeg",
            data: "/9j/AA==",
            width: 800,
            height: 600,
            ...(given.labels
              ? { labels: [{ label: 1, ref: "k1:e3", role: "button", name: "Submit order" }] }
              : {}),
          };
        return result;
      }
      if (name === "browser_batch") {
        // Each step as browser_act runs it, with a named element found in the page as it is.
        for (const step of given.actions as Record<string, unknown>[]) {
          const named = step.named as { role?: string; name: string } | undefined;
          const found = named
            ? resolveNamed([observation().text], named, step.type === "fill")
            : undefined;
          if (found && "error" in found) {
            if ((step.named as { optional?: boolean }).optional) continue;
            return { status: "failed", message: found.error };
          }
          const action = found ? { ...step, named: undefined, target: found.ref } : step;
          await this.execute("browser_act", { tab: "k1", action } as BrowserInput);
          calls.pop();
        }
        return { status: "succeeded", tab: "k1", observation: observation() };
      }
      if (name === "browser_act") {
        const action = given.action as Record<string, unknown>;
        if (action.type === "navigate") url = String(action.url);
        if (action.type === "click" && action.target === "k1:e1") url = "https://shop.test/detail";
        if (action.type === "click" && action.target === "k1:e3") submit();
        if (action.type === "click" && action.target === "k1:e4")
          dialog = { id: "d1", type: "confirm", message: "Place the order?", defaultValue: "" };
        if (action.type === "dialog") {
          dialog = undefined;
          if (action.accept) submit();
        }
        if (action.type === "fill") reference = String(action.text);
        return { status: "succeeded", tab: "k1", observation: observation() };
      }
      return { status: "failed", message: `Unexpected ${name}` };
    },
  };
  return {
    calls,
    submissions,
    capability,
    // A reveal only scrolls; the acts are what the agent did to the page.
    acts: () =>
      calls.filter(
        (call) =>
          call.name === "browser_act" &&
          (call.input.action as { type?: string } | undefined)?.type !== "reveal",
      ),
  };
}

type Call = { name: string; input: Record<string, unknown> };
type Turn = {
  calls?: Call[];
  text?: string;
  chunks?: [string, () => void][];
  streaming?: (message: AssistantMessage) => void;
};
type View = {
  results: string[];
  prompt: string;
  requests: number;
  tools: string[];
};

/** A model that plays `turns` in order, each from what the requests so far showed it. */
function scripted(turns: ((view: View) => Turn)[]) {
  const prompts: string[] = [];
  let ids = 0;
  const streamFn: StreamFn = (model, context) => {
    const prompt = JSON.stringify(context.messages);
    prompts.push(prompt);
    const results = context.messages.flatMap((message) =>
      message.role === "toolResult" ? [JSON.stringify(message.content)] : [],
    );
    const turn = turns[prompts.length - 1]?.({
      results,
      prompt,
      requests: prompts.length,
      tools: getCurrentTools(context.messages).map((tool) => tool.name),
    }) ?? { text: "Out of script." };
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: [
        ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
        ...(turn.calls ?? []).map((call) => ({
          type: "toolCall" as const,
          id: `call-${++ids}`,
          name: call.name,
          arguments: call.input as JsonObject,
        })),
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 10,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 11,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: turn.calls?.length ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    const done = () =>
      stream.push({
        type: "done",
        reason: message.stopReason as "stop" | "toolUse" | "length",
        message,
      });
    if (turn.streaming) {
      stream.push({ type: "start", partial: message });
      const complete = () => {
        message.content.forEach((part, contentIndex) => {
          if (part.type === "toolCall")
            stream.push({ type: "toolcall_end", partial: message, contentIndex, toolCall: part });
        });
        setImmediate(() => {
          turn.streaming?.(message);
          done();
        });
      };
      const next = (index: number) => {
        const chunk = turn.chunks?.[index];
        if (!chunk) return complete();
        stream.push({ type: "toolcall_delta", partial: message, contentIndex: 0, delta: chunk[0] });
        setImmediate(() => {
          chunk[1]();
          next(index + 1);
        });
      };
      next(0);
    } else queueMicrotask(done);
    return stream;
  };
  const model: BrowserAgentModel = {
    model: {
      id: "scripted",
      name: "Scripted",
      api: "openai-completions",
      provider: "test",
      baseUrl: "http://model.invalid",
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 200_000,
      maxTokens: 8_000,
    },
    streamFn,
  };
  return { model, prompts };
}

/** Checks that judge every step kept and every finished report complete, recording each. */
function checks(verdicts: { keeps?: number; complete?: boolean[] } = {}) {
  const asked = {
    commit: [] as string[],
    access: [] as (string | undefined)[],
    finish: [] as string[],
    /** Whether each finish check was shown a screenshot. */
    shown: [] as boolean[],
  };
  const complete = [...(verdicts.complete ?? [])];
  const result: PageChecks = {
    model: "test/checks",
    async commit({ action, access }) {
      asked.commit.push(action);
      asked.access.push(access);
      return verdicts.keeps ?? 1;
    },
    async finish({ answer, screenshot }) {
      asked.finish.push(answer);
      asked.shown.push(screenshot !== undefined);
      const done = complete.length ? complete.shift()! : true;
      return done
        ? { supported: true, complete: true }
        : { supported: true, complete: false, missing: "The order is not placed." };
    },
  };
  return { asked, checks: result };
}

const call = (name: string, input: Record<string, unknown> = {}): Call => ({ name, input });
const open = call("page_navigate", { url: "https://shop.test/" });
const report = (answer: string, refs: string[] = [], status = "done") =>
  call("report", { status, answer, evidenceRefs: refs });

function agent(
  options: Omit<Partial<BrowserAgentOptions>, "model" | "browser"> & {
    model: BrowserAgentModel;
    browser: BrowserCapability;
  },
) {
  return createBrowserAgent({
    task: "Find the kettle's price on shop.test.",
    access: "public",
    checks: checks().checks,
    toolMode: "mixed",
    ...options,
  });
}

test("streaming starts one read and overlaps inference without early approval or delivery", async () => {
  const site = shop();
  const judge = checks();
  const events: BrowserAgentEvent[] = [];
  let approvals = 0;
  const seen: number[][] = [];
  const observe = () => site.calls.filter((c) => c.name === "browser_observe").length;
  const streaming = () => {
    seen.push([
      observe(),
      judge.asked.commit.length,
      approvals,
      site.submissions.length,
      judge.asked.finish.length,
      events.filter((e) => e.type === "report").length,
    ]);
  };
  const { model } = scripted([
    () => ({ calls: [call("page_read"), call("page_read")], streaming }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })],
      streaming,
    }),
    () => ({ calls: [report("Order placed", ["k1:e5"])], streaming }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    start: { url: "https://shop.test/" },
    access: "owner",
    checks: judge.checks,
    approveStep: async () => {
      approvals++;
    },
    onEvent: (e) => events.push(e),
  }).run().result;
  assert.deepEqual(seen, [
    [1, 0, 0, 0, 0, 0],
    [2, 1, 0, 0, 0, 0],
    [2, 1, 1, 1, 1, 0],
  ]);
  assert.equal(result.status, "done");
  assert.equal(judge.asked.finish.length, 1);
  assert.deepEqual(
    events.filter((e) => e.type === "stream").map((e) => e.tool),
    ["page_read", "page_act", "report"],
  );
});

test("the first complete action starts a check while later actions are still arriving", async () => {
  const site = shop();
  const judge = checks({ keeps: 0 });
  const seen: number[][] = [];
  const sample = () => {
    seen.push([judge.asked.commit.length, site.acts().length]);
  };
  const first = { type: "type", ref: "k1:e2", text: 'a } " b' };
  const second = { type: "click", ref: "k1:e3" };
  const json = JSON.stringify({ actions: [first, second] });
  const split = json.indexOf("}") + 1;
  const boundary = json.indexOf("},{") + 1;
  const { model } = scripted([
    () => ({
      calls: [call("page_act", { actions: [first, second] })],
      chunks: [
        [json.slice(0, split), sample],
        [json.slice(split, boundary), sample],
        [json.slice(boundary), sample],
      ],
      streaming: sample,
    }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  await agent({
    model,
    browser: site.capability,
    start: { url: "https://shop.test/" },
    access: "owner",
    approveStep: async () => assert.fail(),
    checks: judge.checks,
  }).run().result;
  assert.deepEqual(seen, [
    [0, 0],
    [1, 0],
    [1, 0],
    [1, 0],
  ]);
  assert.equal(judge.asked.commit.length, 2);
  assert.deepEqual(site.submissions, [first.text]);
});

test("truncated output cannot approve or execute a streamed action", async () => {
  const site = shop();
  const judge = checks();
  let approvals = 0;
  let check: AbortSignal | undefined;
  const { model } = scripted([
    () => ({
      calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })],
      streaming(message) {
        message.stopReason = "length";
      },
    }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  await agent({
    model,
    browser: site.capability,
    start: { url: "https://shop.test/" },
    access: "owner",
    approveStep: async () => {
      approvals++;
    },
    checks: {
      ...judge.checks,
      async commit(input) {
        check = input.signal;
        return 1;
      },
    },
  }).run().result;
  assert.equal(check?.aborted, true);
  assert.equal(approvals, 0);
  assert.deepEqual(site.acts(), []);
});

test("discarded reports cannot deliver, scroll evidence or consume a finish retry", async () => {
  const site = shop();
  const judge = checks();
  const delivered: string[] = [];
  const { model } = scripted([
    () => ({
      calls: [report("Early", ["k1:e3"])],
      streaming(message) {
        const first = message.content[0]!;
        if (first.type === "toolCall")
          first.arguments = { status: "done", answer: "Corrected", evidenceRefs: [] };
      },
    }),
    () => ({ calls: [report("Verified")] }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    start: { url: "https://shop.test/" },
    checks: {
      ...judge.checks,
      async finish(input) {
        await judge.checks.finish(input);
        return { supported: input.answer !== "Corrected", complete: true };
      },
    },
    onEvent(event) {
      if (event.type === "report" && event.outcome === "delivered")
        delivered.push(event.input.answer);
    },
  }).run().result;
  assert.equal(result.answer, "Verified");
  assert.deepEqual(judge.asked.finish, ["Early", "Corrected", "Verified"]);
  assert.deepEqual(delivered, ["Verified"]);
  assert.equal(site.calls.filter((c) => c.name === "browser_act").length, 0);
});

test("a changed final call discards the streamed action check", async () => {
  const site = shop();
  const judge = checks();
  let discarded: AbortSignal | undefined;
  const { model } = scripted([
    () => ({
      calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })],
      streaming(message) {
        const first = message.content[0]!;
        if (first.type === "toolCall")
          first.arguments = { actions: [{ type: "click", ref: "k1:e8" }] };
      },
    }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  await agent({
    model,
    browser: site.capability,
    start: { url: "https://shop.test/" },
    access: "owner",
    approveStep: async () => assert.fail(),
    checks: {
      ...judge.checks,
      async commit(input) {
        discarded ??= input.signal;
        await judge.checks.commit(input);
        return 0;
      },
    },
  }).run().result;
  assert.equal(discarded?.aborted, true);
  assert.equal(judge.asked.commit.length, 2);
  assert.deepEqual(site.submissions, []);
  assert.equal(site.acts().length, 1);
});

test("a done report reaches the caller with its refs as quoted evidence from the page", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({ calls: [report('{"answer":"24 EUR"}', ["k1:e2"])] }),
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.status, "done");
  assert.equal(result.answer, '{"answer":"24 EUR"}');
  assert.deepEqual(result.evidence, ["- paragraph: Price 24 EUR (https://shop.test/detail)"]);
  assert.equal(result.tab, "k1");
  assert.equal(result.url, "https://shop.test/detail");
  assert.equal(result.steps, 3);
});

test("unshown quotes are dropped when the report has supported findings", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({
      calls: [
        call("report", {
          status: "done",
          answer: "24 EUR",
          evidenceRefs: ["k1:e2"],
          evidence: ["Price 99 EUR"],
        }),
      ],
    }),
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.status, "done");
  assert.equal(result.steps, 3);
  assert.deepEqual(result.evidence, ["- paragraph: Price 24 EUR (https://shop.test/detail)"]);
});

test("a page_wait asked for longer than 10 s waits 10 s", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_wait", { text: "Receipt", timeoutMs: 20_000 })] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  const waits = site.calls.flatMap(({ input }) => {
    const action = input.action as { type?: string; timeoutMs?: number } | undefined;
    return action?.type === "wait" ? [action.timeoutMs] : [];
  });
  assert.deepEqual(waits, [10_000]);
});

test("page_wait and page.wait pass several texts through to one wait", async () => {
  const texts = ["Receipt", "Payment declined"];
  const waits = (site: ReturnType<typeof shop>) =>
    site.calls.flatMap(({ input }) => {
      const action = input.action as { type?: string; text?: unknown } | undefined;
      return action?.type === "wait" ? [action.text] : [];
    });
  const tools = shop();
  await agent({
    model: scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [call("page_wait", { text: texts })] }),
    ]).model,
    browser: tools.capability,
  }).run().result;
  assert.deepEqual(waits(tools), [texts]);
  const program = shop();
  await agent({
    model: scripted([
      () => ({ calls: [call("page_run", { code: `await page.wait(${JSON.stringify(texts)})` })] }),
    ]).model,
    toolMode: "javascript",
    browser: program.capability,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.deepEqual(waits(program), [texts]);
});

test("a supported but unfinished report is delivered as partial", async () => {
  const site = shop();
  const verdicts = checks({ complete: [false, false] });
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({ calls: [report("24 EUR", ["k1:e2"])] }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    checks: verdicts.checks,
    task: "Find the cheapest kettle's price on shop.test.",
  }).run().result;
  assert.equal(result.status, "blocked");
  assert.match(result.answer, /^The task is not finished \(missing: The order is not placed\.\)/u);
  assert.equal(result.findings, "24 EUR");
  assert.equal(verdicts.asked.finish.length, 1);
});

test("a public agent never takes a step the check judges kept, and says what to do instead", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })] }),
    ({ results }) => {
      assert.match(
        results.at(-1)!,
        /Refused: .*Submit order.* looks like a step the site would keep/u,
      );
      return { calls: [report("Submitting needs the owner.", [], "needs_owner")] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.status, "needs_owner");
  assert.deepEqual(site.submissions, []);
  assert.equal(site.acts().length, 0);
});

test("a public agent's own session is asked about the session; a tab it was given or handed over is not", async () => {
  const askedOn = async (options: { start?: { tab: string } }, before: Call[]) => {
    const site = shop();
    const verdicts = checks();
    const { model } = scripted([
      ...before.map((step) => () => ({ calls: [step] })),
      () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })] }),
      () => ({ calls: [report("Submitting needs the owner.", [], "needs_owner")] }),
    ]);
    await agent({ model, browser: site.capability, checks: verdicts.checks, ...options }).run()
      .result;
    return verdicts.asked.access.at(-1);
  };
  // Its own tab, opened by itself: a step that stays in the session may go through.
  assert.equal(await askedOn({}, [open]), "public");
  // A tab it was started on may hold someone's sign-in: every kept step is refused there.
  assert.equal(await askedOn({ start: { tab: "k1" } }, [call("page_read")]), "owner");
  // So may a tab the owner has had.
  assert.equal(
    await askedOn({}, [open, call("page_handoff", { reason: "A captcha the page shows." })]),
    "owner",
  );
});

test("a control found by search is known to the check, so a plain click there skips it", async () => {
  const site = shop();
  const verdicts = checks();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_find", { text: "Done" })] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e9" }] })] }),
    () => ({ calls: [report("Clicked.", [], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability, checks: verdicts.checks }).run().result;
  assert.deepEqual(verdicts.asked.commit, []);
  assert.equal(site.acts().length, 1);
});

test("a control shown in an earlier snapshot of the document is known to the check after a result shows only changes", async () => {
  const site = shop();
  const verdicts = checks();
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      // The fill's result shows only the field it changed, and the page writes the form into its
      // address, as Google Flights does, without loading a new document.
      if ((input as { action?: { type?: string } }).action?.type === "fill" && result.observation)
        result.observation = {
          ...result.observation,
          url: "https://shop.test/?reference=A-1",
          text: '- textbox "Reference" [ref=k1:e2]: A-1',
        };
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "type", ref: "k1:e2", text: "A-1" }] })],
    }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({ calls: [report("Clicked.", [], "blocked")] }),
  ]);
  await agent({ model, browser, checks: verdicts.checks }).run().result;
  assert.deepEqual(verdicts.asked.commit, []);
});

test("a control a result shows only among what the action changed is known to the check", async () => {
  const site = shop();
  const verdicts = checks();
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      // The fill opened a dialog whose Done button the result shows only as a change.
      if ((input as { action?: { type?: string } }).action?.type === "fill" && result.observation)
        result.observation = {
          ...result.observation,
          effect: {
            kind: "changed",
            changed: '- dialog [ref=k1:e7]:\n  - button "Done" [ref=k1:e9]',
          },
        };
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "type", ref: "k1:e2", text: "A-1" }] })],
    }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e9" }] })] }),
    () => ({ calls: [report("Clicked.", [], "blocked")] }),
  ]);
  await agent({ model, browser, checks: verdicts.checks }).run().result;
  assert.deepEqual(verdicts.asked.commit, []);
});

test("a result whose changes are all listed leaves out the page the model just read", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      // Typing a reference changes only its field, and the result lists that line.
      const action = (input as { action?: { type?: string } }).action;
      if ((name === "browser_act" || name === "browser_batch") && result.observation)
        result.observation = {
          ...result.observation,
          effect:
            action?.type === "click"
              ? { kind: "changed", changed: "- generic [ref=k1:e6]: many lines", more: 40 }
              : { kind: "changed", changed: '- textbox "Reference" [ref=k1:e2]: A-1' },
        };
      return result;
    },
  };
  let results: string[] = [];
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "type", ref: "k1:e2", text: "A-1" }] })],
    }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e8" }] })] }),
    (view) => {
      results = view.results;
      return { calls: [report("Typed.", [], "blocked")] };
    },
  ]);
  await agent({ model, browser }).run().result;
  const [opened, typed, clicked] = results.slice(-3);
  assert.match(opened!, /page snapshot/u);
  // The typing's result lists its change and points back to the page last shown.
  assert.match(typed!, /Reference.*A-1/u);
  assert.match(typed!, /as in the latest page snapshot above/u);
  assert.doesNotMatch(typed!, /page snapshot ---/u);
  // A change too large to list sends the page whole again.
  assert.match(clicked!, /page snapshot ---/u);
});

test("a ref named only by an extracted copy of the page, or by a search of an earlier document, gets the check", async () => {
  for (const way of ["extracted", "navigated"] as const) {
    const site = shop();
    const verdicts = checks();
    let running: ReturnType<typeof agent> | undefined;
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => {
        // A copy read outside the browser is the site's text and can name a control anything.
        if (way === "extracted")
          running!.extracted("https://shop.test/", '- button "Done" [ref=k1:e9]');
        return { calls: [call("page_find", { text: way === "extracted" ? "Kettle" : "Done" })] };
      },
      () => ({
        calls:
          way === "navigated"
            ? [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })]
            : [],
      }),
      () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e9" }] })] }),
      () => ({ calls: [report("Clicked.", [], "blocked")] }),
    ]);
    // A new document tags its refs afresh, as the browser does; the shop reuses its tab's tag.
    const browser: BrowserCapability = {
      async execute(name, input, signal) {
        const result = await site.capability.execute(name, input, signal);
        if (result.observation?.url.endsWith("/detail"))
          result.observation = {
            ...result.observation,
            text: result.observation.text.replaceAll("[ref=k1:", "[ref=d1:"),
          };
        return result;
      },
    };
    running = agent({ model, browser, checks: verdicts.checks });
    await running.run().result;
    assert.equal(verdicts.asked.commit.length, 1, way);
  }
});

test("a public agent skips the check for a step that plainly keeps nothing", async () => {
  const site = shop();
  const verdicts = checks();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "type", ref: "k1:e2", text: "A-1" }] })],
    }),
    () => ({ calls: [report("Typed.", ["k1:e2"], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability, checks: verdicts.checks }).run().result;
  assert.deepEqual(verdicts.asked.commit, []);
  assert.equal(site.acts().length, 1);
});

test("an owner agent takes a kept step only once it is approved, and not when refused", async () => {
  for (const approve of [true, false]) {
    const site = shop();
    const approvals: { action: string; url: string; control?: string }[] = [];
    let finished = 0;
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })] }),
      ({ results }) =>
        approve
          ? { calls: [report("R-1", ["k1:e5"])] }
          : (assert.match(results.at(-1)!, /Failed: The owner did not approve/u),
            { calls: [report("Not approved.", [], "needs_owner")] }),
    ]);
    const result = await agent({
      model,
      browser: site.capability,
      access: "owner",
      approveStep: async (step) => {
        approvals.push({ action: step.action, url: step.url, control: step.control?.name });
        if (!approve) throw new Error("The owner did not approve this step.");
        return { finish: () => void finished++ };
      },
    }).run().result;
    assert.deepEqual(approvals, [
      { action: 'click button "Submit order"', url: "https://shop.test/", control: "Submit order" },
    ]);
    assert.deepEqual(site.submissions, approve ? [""] : []);
    assert.equal(finished, approve ? 1 : 0);
    assert.equal(result.status, approve ? "done" : "needs_owner");
  }
});

test("a variable reaches the browser by its trusted path; the model, checks and approval see only its name", async () => {
  const phone = "+36 30 555 0142";
  const site = shop();
  const registered: unknown[] = [];
  const browser: BrowserCapability = {
    execute: (name, input, signal) => site.capability.execute(name, input, signal),
    async setVariables(variables) {
      registered.push(variables);
    },
  };
  const verdicts = checks();
  const approvals: string[] = [];
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "type", ref: "k1:e2", text: "%phone%" },
            { type: "click", ref: "k1:e3" },
          ],
        }),
      ],
    }),
    () => ({ calls: [report("R-1", ["k1:e5"])] }),
  ]);
  const result = await agent({
    model,
    browser,
    access: "owner",
    checks: verdicts.checks,
    approveStep: async (step) => void approvals.push(step.action + step.pageText),
    variables: { phone: { value: phone, description: "Owner's mobile number" } },
  }).run().result;
  assert.equal(result.status, "done");
  assert.deepEqual(registered, [{ phone: { value: phone } }]);
  // The system prompt travels in each request's messages.
  assert.match(prompts[0]!, /- %phone%: Owner's mobile number/u);
  assert.deepEqual(site.submissions, ["%phone%"]);
  assert.ok([...verdicts.asked.commit, ...approvals].some((seen) => seen.includes("%phone%")));
  for (const seen of [...prompts, ...verdicts.asked.commit, ...approvals])
    assert.equal(seen.includes(phone), false);
});

test("variables need a browser that takes them, valid names and values, and origins for a public agent", () => {
  const { model } = scripted([]);
  const site = shop();
  const browser = { ...site.capability, setVariables: async () => {} };
  const phone = {
    value: "+36 30 555 0142",
    description: "Owner's mobile number",
    origins: ["https://shop.test"],
  };
  assert.throws(
    () => agent({ model, browser: site.capability, variables: { phone } }),
    /capability with setVariables/u,
  );
  assert.throws(
    () => agent({ model, browser, variables: { "my phone": phone } }),
    /must be a letter/u,
  );
  assert.throws(
    () => agent({ model, browser, variables: { pin: { ...phone, value: "123" } } }),
    /at least 4 characters/u,
  );
  // A public agent's value goes only to the sites it names.
  for (const origins of [undefined, []])
    assert.throws(
      () => agent({ model, browser, variables: { phone: { ...phone, origins } } }),
      /public agent's variable phone needs the origins/u,
    );
  agent({ model, browser, variables: { phone } });
  agent({
    model,
    browser,
    access: "owner",
    approveStep: async () => {},
    variables: { phone: { ...phone, origins: undefined } },
  });
});

test("a drag is a kept step named by both of its elements", async () => {
  const site = shop();
  const approvals: string[] = [];
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "drag", ref: "k1:e3", to: "k1:e2" }] })],
    }),
    () => ({ calls: [report("Dragged.", [], "blocked")] }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async (step) => void approvals.push(step.action),
  }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.deepEqual(approvals, ['drag button "Submit order" onto textbox "Reference"']);
  assert.deepEqual(site.acts().at(-1)?.input, {
    tab: "k1",
    action: { type: "drag", target: "k1:e3", to: "k1:e2" },
  });
});

test("page_run drags between live names after the step check", async () => {
  const site = shop();
  const verdicts = checks({ keeps: 0 });
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_run", { steps: [{ drag: "Show more", to: "Reference" }] })] }),
    () => ({ calls: [report("Dragged.", [], "blocked")] }),
  ]);
  const result = await agent({ model, browser: site.capability, checks: verdicts.checks }).run()
    .result;
  assert.equal(result.failure, undefined, result.error);
  assert.deepEqual(verdicts.asked.commit, ['drag button "Show more" onto textbox "Reference"']);
  assert.deepEqual(site.acts().at(-1)?.input, {
    tab: "k1",
    action: { type: "drag", target: "k1:e8", to: "k1:e2" },
  });
});

test("a held click goes to the browser with its hold, after the same step check as a click", async () => {
  const site = shop();
  const verdicts = checks({ keeps: 0 });
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "click", ref: "k1:e3", holdMs: 3000 },
            { type: "click", ref: "k1:e3" },
          ],
        }),
      ],
    }),
    () => ({ calls: [call("page_screenshot")] }),
    () => ({ calls: [call("page_click_at", { x: 20, y: 20, holdMs: 10_000 })] }),
    () => ({ calls: [report("Held.", [], "blocked")] }),
  ]);
  const result = await agent({ model, browser: site.capability, checks: verdicts.checks }).run()
    .result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(site.calls.filter((entry) => entry.name === "browser_batch").length, 0);
  assert.deepEqual(
    site.acts().map((entry) => entry.input.action),
    [
      { type: "click", target: "k1:e3", holdMs: 3000 },
      { type: "click", target: "k1:e3" },
      { type: "visual_click", screenshot: "shot-1", x: 20, y: 20, holdMs: 10_000 },
    ],
  );
  assert.deepEqual(verdicts.asked.commit, [
    'click button "Submit order"',
    'click button "Submit order"',
    'click at (20, 20) on the screenshot, on button "Submit order"',
  ]);
});

test("an owner agent needs an approval hook, and a public one takes none", () => {
  const { model } = scripted([]);
  const site = shop();
  assert.throws(
    () => agent({ model, browser: site.capability, access: "owner" }),
    /needs approveStep/u,
  );
  assert.throws(
    () => agent({ model, browser: site.capability, approveStep: async () => {} }),
    /nothing to approve/u,
  );
});

test("accepting a dialog is a kept step, answered by the dialog's id once approved", async () => {
  const site = shop();
  const approvals: string[] = [];
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e4" }] })] }),
    ({ results }) => {
      assert.match(
        results.at(-1)!,
        /confirm dialog and takes no other input until it is answered: .*Place the order/u,
      );
      return { calls: [call("page_dialog", { accept: true })] };
    },
    () => ({ calls: [report("R-1", ["k1:e5"])] }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async (step) => void approvals.push(step.action),
  }).run().result;
  assert.equal(result.status, "done");
  assert.deepEqual(approvals, [
    'click button "Confirm order"',
    'accept the page\'s confirm "Place the order?"',
  ]);
  assert.deepEqual(site.acts().at(-1)?.input, {
    tab: "k1",
    action: { type: "dialog", dialog: "d1", accept: true },
  });
});

test("the finish check looks for all of an answer's unshown values in one search", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [report("Delivery to Lisbon costs 17 EUR, and to Porto 19 EUR.")] }),
  ]);
  const { asked, checks: judged } = checks();
  await agent({ model, browser: site.capability, checks: judged }).run().result;
  assert.equal(asked.finish.length, 1);
  const searches = site.calls.filter(
    (entry) => entry.name === "browser_observe" && entry.input.search,
  );
  assert.equal(searches.length, 1);
  assert.equal(searches[0]!.input.search, "/17|19/i");
});

test("a public agent's page_act list goes to the browser as one batch", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "type", name: "Reference", text: "A-1" },
            { type: "click", role: "button", name: "Done", optional: true },
          ],
        }),
      ],
    }),
    () => ({ calls: [report("Typed.", ["k1:e2"])] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  const batches = site.calls.filter((entry) => entry.name === "browser_batch");
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0]!.input.actions, [
    { type: "fill", named: { name: "Reference", plain: true }, text: "A-1" },
    { type: "click", named: { role: "button", name: "Done", optional: true, plain: true } },
  ]);
});

for (const [description, code, batches] of [
  ["independent edits", "await page.fill('k1:e2','A'); await page.fill('k1:e2','B');", 1],
  [
    "inspected values",
    "const a = await page.fill('k1:e2','A'); if(a) await page.fill('k1:e2','B');",
    0,
  ],
  ["possible submission", "await page.fill('k1:e2','A'); await page.click('k1:e3')", 0],
  ["named lookup", "await page.fill('Reference','A'); await page.fill('Reference','B')", 0],
] as const) {
  test("automatic form batching: " + description, async () => {
    const site = shop();
    const { model } = scripted([
      () => ({ calls: [call("page_run", { code })] }),
      () => ({ calls: [report("Typed.", ["k1:e2"])] }),
    ]);
    await agent({
      model,
      toolMode: "javascript",
      batchForms: true,
      browser: site.capability,
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(site.calls.filter((c) => c.name === "browser_batch").length, batches);
    assert.deepEqual(site.submissions, []);
    const fills = site.acts().filter((c) => (c.input.action as { type: string }).type === "fill");
    assert.equal(fills.length, batches ? 0 : description === "possible submission" ? 1 : 2);
    if (batches)
      assert.equal(
        (site.calls.find((c) => c.name === "browser_batch")!.input.actions as unknown[]).length,
        2,
      );
  });
}

test("path mode leads with a checked route and saves one request for the same detail page", async () => {
  for (const toolMode of ["javascript", "path"] as const) {
    const path = toolMode === "path";
    const prompt = systemPrompt({ toolMode, access: "public", maxSteps: 10 });
    assert.equal(prompt.includes("page.path("), path);
    assert.equal(prompt.includes('await page.click("k3:e12"); await page.click("Newest")'), !path);
    const site = shop();
    const codes = path
      ? ['await page.path("k1:e8","Blue kettle")']
      : ['await page.click("k1:e8")', 'await page.click("k1:e1")'];
    const { model, prompts } = scripted([
      ...codes.map((code) => () => ({ calls: [call("page_run", { code })] })),
      ({ results }) => {
        assert.match(results.at(-1)!, /Price 24 EUR/);
        return { calls: [report("24 EUR", ["k1:e2"])] };
      },
    ]);
    const result = await agent({
      model,
      browser: site.capability,
      toolMode,
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(result.status, "done", result.error);
    assert.deepEqual(result.evidence, ["- paragraph: Price 24 EUR (https://shop.test/detail)"]);
    assert.deepEqual(
      site.acts().map((c) => c.input.action),
      [
        { type: "click", target: "k1:e8" },
        { type: "click", target: "k1:e1" },
      ],
    );
    assert.equal(prompts.length, path ? 2 : 3);
  }
});

for (const [scenario, label, clicks, expected] of [
  ["exact visible label", "show MORE", 2, /Done/],
  ["short prefix", "Show", 1, /0 exact matches/],
  ["ambiguous", "Show more", 1, /2 exact matches/],
  ["approval", "Submit order", 1, /refused|not approved|submit order/i],
  ["different site", "Show more", 1, /new origin/],
  ["over limit", "Show more", 0, /At most 12/],
] as const) {
  test("page.path stops safely or follows an observed label: " + scenario, async () => {
    const site = shop();
    const browser: BrowserCapability = {
      async execute(name, input, signal) {
        const result = await site.capability.execute(name, input, signal);
        if (result.observation && name === "browser_act") {
          if (scenario === "ambiguous")
            result.observation.text += '\n- button "Show more" [ref=k1:e99]';
          if (scenario === "different site") result.observation.url = "https://other.test/";
        }
        return result;
      },
    };
    const labels = Array(scenario === "over limit" ? 12 : 1).fill(label);
    const code =
      "await page.path(" + ["k1:e8", ...labels].map((x) => JSON.stringify(x)).join(",") + ")";
    const { model } = scripted([
      () => ({ calls: [call("page_run", { code })] }),
      ({ results }) => {
        assert.match(results.at(-1)!, expected);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({
      model,
      browser,
      toolMode: "path",
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.equal(site.acts().length, clicks);
    assert.deepEqual(site.submissions, []);
  });
}

test("a later ref in a batch goes to the browser as its element's exact name", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "type", ref: "k1:e2", text: "A-1" },
            { type: "type", ref: "k1:e2", text: "A-2" },
          ],
        }),
      ],
    }),
    () => ({ calls: [report("Typed.", ["k1:e2"])] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  const batch = site.calls.find((entry) => entry.name === "browser_batch");
  assert.deepEqual(batch?.input.actions, [
    { type: "fill", target: "k1:e2", text: "A-1" },
    {
      type: "fill",
      named: { role: "textbox", name: "Reference", exact: true, plain: true },
      text: "A-2",
    },
  ]);
});

test("a page_act action finds its element by name when it runs", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "type", name: "Reference", text: "A-1" },
            { type: "click", role: "button", name: "Submit order" },
          ],
        }),
      ],
    }),
    () => ({ calls: [report("Ordered.", ["k1:e5"])] }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async () => {},
  }).run().result;
  assert.equal(result.status, "done");
  assert.deepEqual(site.submissions, ["A-1"]);
  assert.deepEqual(
    site.acts().map((entry) => (entry.input.action as { target?: string }).target),
    ["k1:e2", "k1:e3"],
  );
});

test("an optional named action whose element is not there is skipped, and the call goes on", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "type", name: "Reference", text: "A-1" },
            { type: "click", role: "button", name: "Done", optional: true },
            { type: "click", role: "button", name: "Submit order" },
          ],
        }),
      ],
    }),
    () => ({ calls: [report("Ordered.", ["k1:e5"])] }),
  ]);
  const result = await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async () => {},
  }).run().result;
  assert.equal(result.status, "done");
  assert.deepEqual(site.submissions, ["A-1"]);
});

test("a page_act action whose name matches nothing stops the call, after reading the page again", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "type", name: "Reference", text: "A-1" },
            { type: "click", role: "option", name: "Express delivery" },
            { type: "click", role: "button", name: "Submit order" },
          ],
        }),
      ],
    }),
    ({ results }) => {
      assert.match(
        results.at(-1)!,
        /Failed at action 2 of 3: No element matches option \\"Express delivery\\"/u,
      );
      return { calls: [report("Not available.", [], "blocked")] };
    },
  ]);
  await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async () => {},
  }).run().result;
  assert.deepEqual(site.submissions, []);
  assert.deepEqual(
    site.acts().map((entry) => (entry.input.action as { target?: string }).target),
    ["k1:e2"],
  );
  assert.ok(
    site.calls.findLastIndex((entry) => entry.name === "browser_observe") >
      site.calls.findIndex((entry) => entry.name === "browser_act"),
  );
});

test("a turn's later calls are refused once an earlier one left the page", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] }),
        call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] }),
      ],
    }),
    ({ results }) => {
      assert.match(
        results.at(-1)!,
        /Not run: an earlier call in this turn failed or changed the page/u,
      );
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  await agent({ model, browser: site.capability }).run().result;
  assert.deepEqual(
    site.acts().map((entry) => (entry.input.action as { target?: string }).target),
    ["k1:e1"],
  );
});

test("a screenshot reaches the model as an image, and a point of it is clicked by its id", async () => {
  const site = shop();
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_screenshot")] }),
    () => ({ calls: [call("page_click_at", { x: 120, y: 40 })] }),
    () => ({ calls: [report("Clicked.", [], "blocked")] }),
  ]);
  await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async () => {},
  }).run().result;
  assert.match(prompts[2]!, /"type":"image","mimeType":"image\/jpeg"/u);
  assert.deepEqual(site.acts().at(-1)?.input, {
    tab: "k1",
    action: { type: "visual_click", screenshot: "shot-1", x: 120, y: 40 },
  });
});

test("a labeled screenshot lists each number with the ref it names, which a click takes", async () => {
  const site = shop();
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_screenshot", { labels: true })] }),
    () => ({ calls: [report("Seen.", [], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  assert.deepEqual(site.calls.findLast((entry) => entry.name === "browser_observe")?.input, {
    tab: "k1",
    screenshot: true,
    labels: true,
  });
  assert.match(prompts[2]!, /Labels:\\n1: button \\"Submit order\\" \[ref=k1:e3\]/u);
});

test("finding text reveals its first match without re-observing the page", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_find", { text: "Kettle" })] }),
    () => ({ calls: [report("Not here.", [], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  const reveals = site.calls.filter(
    (entry) => (entry.input.action as { type?: string } | undefined)?.type === "reveal",
  );
  assert.deepEqual(
    reveals.map((entry) => entry.input.action),
    [{ type: "reveal", target: "k1:e2" }],
  );
  assert.equal(site.calls.filter((entry) => entry.name === "browser_observe").length, 1);
});

test("a done report scrolls its first cited line into view while it is checked, before it returns", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [report("The kettle is linked.", ["[ref=k1:e1]"])] }),
  ]);
  const order: string[] = [];
  const verdicts = checks();
  const finish = verdicts.checks.finish;
  verdicts.checks.finish = (input) => {
    order.push("finish");
    return finish(input);
  };
  const capability: BrowserCapability = {
    execute: (name, input, signal) => {
      const action = (input as { action?: { type: string; target?: string } }).action;
      if (action?.type === "reveal") order.push(`reveal ${action.target}`);
      return site.capability.execute(name, input, signal);
    },
  };
  const result = await agent({ model, browser: capability, checks: verdicts.checks }).run().result;
  order.push("returned");
  assert.equal(result.status, "done");
  assert.deepEqual([...order].sort(), ["finish", "returned", "reveal k1:e1"]);
  assert.equal(order.at(-1), "returned");
});

test("an unnamed control is checked with what sits beside it", async () => {
  const site = shop();
  const verdicts = checks();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e6" }] })] }),
    () => ({ calls: [report("Needs the owner.", [], "needs_owner")] }),
  ]);
  await agent({ model, browser: site.capability, checks: verdicts.checks }).run().result;
  assert.match(
    verdicts.asked.commit[0]!,
    /^click generic "" \(beside: .*textbox "Reference".*button "Submit order"/u,
  );
});

test("a click at a point, and a scroll that asks, return the next screenshot with the page", async () => {
  const site = shop();
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_screenshot")] }),
    () => ({ calls: [call("page_click_at", { x: 120, y: 300 })] }),
    () => ({ calls: [call("page_scroll", { direction: "down", screenshot: true })] }),
    () => ({ calls: [call("page_scroll", { direction: "down" })] }),
    () => ({ calls: [report("Looked.", [], "blocked")] }),
  ]);
  await agent({
    model,
    browser: site.capability,
    access: "owner",
    approveStep: async () => {},
  }).run().result;
  // The click's result and the asking scroll's carry an image; the plain scroll's does not.
  assert.match(prompts[3]!, /"type":"image","mimeType":"image\/jpeg"/u);
  const shots = site.calls.filter(
    (entry) => entry.name === "browser_observe" && entry.input.screenshot,
  );
  assert.equal(shots.length, 3);
  const plain = (JSON.parse(prompts[5]!) as { role: string; content: { type: string }[] }[])
    .filter((message) => message.role === "toolResult")
    .at(-1)!;
  assert.deepEqual(
    plain.content.map((part) => part.type),
    ["text"],
  );
  assert.deepEqual(
    site.acts().map((entry) => (entry.input.action as { type: string }).type),
    ["visual_click", "scroll", "scroll"],
  );
  // The scroll goes to the browser as the plain action.
  assert.equal("screenshot" in (site.acts()[1]!.input.action as object), false);
});

test("the finish check sees the page now when the agent worked from screenshots there", async () => {
  const finished = async (before: Call[]) => {
    const site = shop();
    const verdicts = checks();
    const { model } = scripted([
      ...before.map((step) => () => ({ calls: [step] })),
      () => ({ calls: [report("The kettle picture is shown.")] }),
    ]);
    await agent({ model, browser: site.capability, checks: verdicts.checks }).run().result;
    return {
      shown: verdicts.asked.shown,
      shots: site.calls.filter(
        (entry) => entry.name === "browser_observe" && entry.input.screenshot,
      ).length,
    };
  };
  // One screenshot for the agent, and a new one for the check.
  assert.deepEqual(await finished([open, call("page_screenshot")]), { shown: [true], shots: 2 });
  // A task done from the page's text costs no screenshot.
  assert.deepEqual(await finished([open, call("page_read")]), { shown: [false], shots: 0 });
});

test("a click at a point of the screenshot is checked by the element there", async () => {
  const clickAt = async (point: { x: number; y: number }) => {
    const site = shop();
    const verdicts = checks();
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [call("page_screenshot")] }),
      () => ({ calls: [call("page_click_at", point)] }),
      () => ({ calls: [report("Submitting needs the owner.", [], "needs_owner")] }),
    ]);
    await agent({ model, browser: site.capability, checks: verdicts.checks }).run().result;
    return { asked: verdicts.asked.commit, acts: site.acts() };
  };
  // The check reads which control the point is on, not only its coordinates.
  const button = await clickAt({ x: 120, y: 40 });
  assert.deepEqual(button.asked, [
    'click at (120, 40) on the screenshot, on button "Submit order"',
  ]);
  assert.equal(button.acts.length, 0);
  // A link is checked: followed by a point, it would open a page without the owner's rules.
  const link = await clickAt({ x: 120, y: 80 });
  assert.deepEqual(link.asked, ['click at (120, 80) on the screenshot, on link "Blue kettle"']);
  // A point on nothing the snapshot shows, such as a canvas, is checked by its coordinates.
  const canvas = await clickAt({ x: 120, y: 300 });
  assert.deepEqual(canvas.asked, ["click at (120, 300) on the screenshot"]);
  // A plain button there keeps nothing, so a public helper clicks it unchecked.
  const plain = await clickAt({ x: 120, y: 120 });
  assert.deepEqual(plain.asked, []);
  assert.equal(plain.acts.length, 1);
});

test("each model call and tool call is timed apart, so a trace splits model time from browser time", async () => {
  const site = shop();
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const execute = site.capability.execute.bind(site.capability);
  const browser: BrowserCapability = {
    ...site.capability,
    async execute(name, input) {
      if (name === "browser_open") await wait(300);
      return await execute(name, input);
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [report('{"answer":"24 EUR"}')] }),
  ]);
  const slow: BrowserAgentModel = {
    ...model,
    streamFn: async (...args) => {
      await wait(20);
      return await model.streamFn(...args);
    },
  };
  const events: BrowserAgentEvent[] = [];
  await agent({ model: slow, browser, onEvent: (event) => events.push(event) }).run().result;
  const calls = events.flatMap((event) => (event.type === "model" ? [event] : []));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    // Far below the browser call it never includes, however loaded the machine is.
    assert.ok(call.ms >= 15 && call.ms < 200, `model call took ${call.ms} ms`);
    assert.deepEqual(call.usage, { input: 10, cached: 0, output: 1 });
  }
  const navigate = events.find((event) => event.type === "tool" && event.tool === "page_navigate");
  assert.ok(
    navigate?.type === "tool" && navigate.ms >= 295,
    `navigate took ${JSON.stringify(navigate)}`,
  );
});

test("a run that stops without reporting is reminded once, then ends blocked", async () => {
  const site = shop();
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ text: "The kettle costs 24 EUR." }),
    () => ({ text: "Still 24 EUR." }),
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.match(prompts[2]!, /You stopped without calling report/u);
  assert.equal(result.status, "blocked");
  assert.equal(result.failure, "no-report");
  assert.equal(result.findings, "Still 24 EUR.");
});

test("stopping during approval releases the approval and permits one submission on resume", async () => {
  const site = shop();
  const controller = new AbortController();
  const submit = () => ({
    calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e3" }] })],
    streaming: () => {},
  });
  const { model } = scripted([
    submit,
    submit,
    () => ({ calls: [report("Order placed", ["k1:e5"])] }),
  ]);
  let finished = 0;
  const subject = agent({
    model,
    browser: site.capability,
    access: "owner",
    start: { url: "https://shop.test/" },
    async approveStep() {
      controller.abort();
      return { finish: () => finished++ };
    },
  });
  const result = await subject.run({ signal: controller.signal }).result;
  assert.equal(result.status, "stopped");
  assert.equal(finished, 1);
  assert.deepEqual(site.submissions, []);
  const resumed = await subject.run({ message: "Resume and submit." }).result;
  assert.equal(resumed.tab, result.tab);
  assert.equal(finished, 2);
  assert.equal(site.submissions.length, 1);
});

test("a stopped agent resumes in the same tab with its history and the caller's message", async () => {
  const site = shop();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_read")] }),
    ({ prompt }) => {
      assert.match(prompt, /The owner says: look at the detail page/u);
      return { calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] };
    },
    () => ({ calls: [report("24 EUR", ["k1:e2"])] }),
  ]);
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      signal?.throwIfAborted();
      // The second turn's read waits until the run is stopped.
      if (name === "browser_observe" && prompts.length === 2) {
        release();
        await new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      return site.capability.execute(name, input, signal);
    },
  };
  const subject = agent({ model, browser });
  const first = subject.run();
  await held;
  first.stop("The owner paused the task.");
  const stopped = await first.result;
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.tab, "k1");
  assert.equal(prompts.length, 2);
  const resumed = await subject.run({ message: "The owner says: look at the detail page." }).result;
  assert.equal(resumed.status, "done");
  assert.equal(resumed.url, "https://shop.test/detail");
  assert.equal(site.calls.filter((entry) => entry.name === "browser_open").length, 1);
});

for (const remaining of [1, 2, 3, 4]) {
  test(`an unsupported report with ${remaining} turns left ${remaining <= 3 ? "is delivered" : "can retry"}`, async () => {
    const site = shop();
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [report("Unknown", [])] }),
      () => ({ calls: [report("Partial", [], "blocked")] }),
    ]);
    const verdicts = checks();
    verdicts.checks.finish = async () => ({ supported: false, complete: false });
    const result = await agent({
      model,
      browser: site.capability,
      checks: verdicts.checks,
      maxSteps: remaining + 1,
    }).run().result;
    assert.equal(result.steps, remaining <= 3 ? 2 : 3);
    assert.equal(result.status, "blocked");
  });
}

test("the last quarter counts turns and the final turn may only report", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_read")] }),
    () => ({ calls: [call("page_read")] }),
    ({ results, prompt }) => {
      assert.match(results.at(-1)!, /Turn 3 of 4/u);
      assert.match(prompt, /final turn.*what you found so far/u);
      return { calls: [call("page_read"), report("Partial findings", [], "blocked")] };
    },
  ]);
  const subject = agent({ model, browser: site.capability, maxSteps: 4 });
  const result = await subject.run().result;
  // The final turn's read was refused; its report ran.
  const refused = subject
    .history()
    .filter((message) => message.role === "toolResult" && message.toolName === "page_read")
    .at(-1);
  assert.match(JSON.stringify(refused), /Not run: This is your final turn/u);
  assert.equal(result.steps, 4);
  assert.equal(result.findings, "Partial findings");
  assert.equal(result.failure, undefined, result.error);
});

/**
 * `model`, except that the requests `hangs` picks never answer: they end only when their call is
 * aborted, as a model call that is still thinking does. The others go to `model` in order.
 */
function slow(model: BrowserAgentModel, hangs: (request: number, prompt: string) => boolean) {
  let requests = 0;
  const streamFn: StreamFn = (called, context, options) => {
    if (!hangs(++requests, JSON.stringify(context.messages)))
      return model.streamFn(called, context, options);
    const stream = createAssistantMessageEventStream();
    const aborted: AssistantMessage = {
      role: "assistant",
      content: [],
      api: called.api,
      provider: called.provider,
      model: called.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "aborted",
      errorMessage: "Request was aborted.",
      timestamp: Date.now(),
    };
    options?.signal?.addEventListener(
      "abort",
      () => stream.push({ type: "error", reason: "aborted", error: aborted }),
      { once: true },
    );
    return stream;
  };
  return { ...model, streamFn };
}

test("a model call that runs into a run's final turn is cut off, and the final turn reports", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    ({ prompt }) => {
      assert.match(prompt, /final turn.*what you found so far/u);
      return { calls: [call("page_read"), report("Partial findings", [], "blocked")] };
    },
  ]);
  const started = Date.now();
  const subject = agent({
    model: slow(model, (request) => request === 2),
    browser: site.capability,
    timeLimitMs: 1_000,
  });
  const result = await subject.run().result;
  // The final turn begins half way through so short a limit; the run ends well before its end.
  assert.ok(Date.now() - started < 900);
  assert.equal(result.findings, "Partial findings");
  assert.equal(result.status, "blocked");
  assert.equal(result.failure, undefined, result.error);
  assert.equal(result.steps, 2);
  const refused = subject
    .history()
    .filter((message) => message.role === "toolResult" && message.toolName === "page_read")
    .at(-1);
  assert.match(JSON.stringify(refused), /Not run: This is your final turn/u);
});

test("a run whose final turn does not answer in time ends at its limit, as a time limit", async () => {
  const site = shop();
  const { model } = scripted([() => ({ calls: [open] })]);
  const result = await agent({
    model: slow(model, (request) => request > 1),
    browser: site.capability,
    timeLimitMs: 600,
  }).run().result;
  assert.equal(result.status, "blocked");
  assert.equal(result.failure, "time-limit");
  assert.equal(result.steps, 1);
});

/** `model`, except that the requests `overflows` picks fail as too long for its context window. */
function overflowing(
  model: BrowserAgentModel,
  overflows: (request: number, prompt: string) => boolean,
) {
  let requests = 0;
  const streamFn: StreamFn = (called, context, options) => {
    if (!overflows(++requests, JSON.stringify(context.messages)))
      return model.streamFn(called, context, options);
    const stream = createAssistantMessageEventStream();
    const failed: AssistantMessage = {
      role: "assistant",
      content: [],
      api: called.api,
      provider: called.provider,
      model: called.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
      timestamp: Date.now(),
    };
    queueMicrotask(() => stream.push({ type: "error", reason: "error", error: failed }));
    return stream;
  };
  return { ...model, streamFn };
}

/** The page snapshots a request or history carries whole, not cut to the line saying so. */
const snapshotsIn = (prompt: string) =>
  prompt
    .split("--- page snapshot ---")
    .slice(1)
    .filter((part) => !part.startsWith("\\n[Older")).length;

test("a request too long for the model is made again with only the newest page, and evidence from older pages still counts", async () => {
  const site = shop();
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    ({ prompt }) => {
      assert.match(prompt, /Price 24 EUR/u);
      assert.doesNotMatch(prompt, /Submit order/u);
      return { calls: [report("24 EUR", ["k1:e2", "k1:e3"])] };
    },
    // Later requests stay cut to the newest page.
    ({ prompt }) => {
      assert.equal(snapshotsIn(prompt), 1);
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  const subject = agent({
    model: overflowing(model, (_request, prompt) => snapshotsIn(prompt) > 1),
    browser: site.capability,
  });
  const result = await subject.run().result;
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(result.evidence, [
    "- paragraph: Price 24 EUR (https://shop.test/detail)",
    '- button "Submit order" (https://shop.test/)',
  ]);
  assert.equal(result.steps, 3);
  assert.equal(prompts.length, 3);
  // The history itself keeps every page, and no failed call.
  const history = JSON.stringify(subject.history());
  assert.equal(snapshotsIn(history), 2);
  assert.doesNotMatch(history, /too long/u);
});

test("a request still too long with only the newest page ends the run as a model error", async () => {
  const site = shop();
  const { model } = scripted([() => ({ calls: [open] })]);
  const result = await agent({
    model: overflowing(model, (request) => request > 1),
    browser: site.capability,
  }).run().result;
  assert.equal(result.status, "blocked");
  assert.equal(result.failure, "model-error");
  assert.match(result.error ?? "", /too long/u);
});

test("an action's result names the file it downloaded once, and no other artifact", async () => {
  const site = shop();
  const execute = site.capability.execute.bind(site.capability);
  const provenance = {
    tab: "k1",
    origin: "https://shop.test",
    account: null,
    sha256: "0".repeat(64),
  };
  const invoice = {
    id: "6f0c2a1e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    name: "invoice.csv",
    size: 120,
    provenance,
  };
  /** The task's artifacts so far, as every result lists them. */
  const artifacts: NonNullable<BrowserResult["artifacts"]> = [
    // A file the task was given, and evidence the browser saved: neither is a download.
    { id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", name: "given.pdf", size: 10 },
    {
      id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      name: "recording.webm",
      size: 20,
      mediaType: "video/webm",
      evidence: "recording",
    },
  ];
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const action = (input as { action?: { type?: string; target?: string } }).action;
      if (name === "browser_act" && action?.type === "click" && action.target === "k1:e8")
        artifacts.push(invoice);
      const result = await execute(name, input, signal);
      return name === "browser_act" || name === "browser_open"
        ? { ...result, artifacts: [...artifacts] }
        : result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e8" }] })] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e6" }] })] }),
    () => ({ calls: [report("Downloaded the invoice.", [], "blocked")] }),
  ]);
  const events: BrowserAgentEvent[] = [];
  const result = await agent({
    model,
    browser,
    checks: checks({ keeps: 0 }).checks,
    onEvent: (event) => events.push(event),
  }).run().result;
  assert.equal(result.failure, undefined, result.error);
  const outputs = events.flatMap((event) => (event.type === "tool" ? [event.output] : []));
  assert.match(
    outputs[1]!,
    /^Done\.\nDownloaded, and saved as task artifacts; do not download these again:\n- "invoice\.csv", 120 bytes \[artifact=6f0c2a1e-3b4d-4e5f-8a9b-0c1d2e3f4a5b\]\n/u,
  );
  for (const output of outputs) assert.doesNotMatch(output, /given\.pdf|recording\.webm/u);
  assert.doesNotMatch(outputs[2]!, /invoice/u);
});

/**
 * The shop, where the kettle's link redirects to another site, and the start page does too when
 * opened at `/away`; that site shows a line that must never reach the model.
 */
function redirecting() {
  const site = shop();
  const execute = site.capability.execute.bind(site.capability);
  const elsewhere = "https://elsewhere.test/landing";
  const history: string[] = [];
  let at = "";
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const given = input as Record<string, unknown>;
      const action = given.action as { type?: string; target?: string } | undefined;
      let result: BrowserResult;
      if (name === "browser_open" && String(given.url).endsWith("/away")) {
        result = await execute(name, { ...given, url: elsewhere } as BrowserInput, signal);
      } else if (name === "browser_act" && action?.type === "click" && action.target === "k1:e1") {
        history.push(at);
        result = await execute(
          name,
          { tab: "k1", action: { type: "navigate", url: elsewhere } } as BrowserInput,
          signal,
        );
      } else if (name === "browser_act" && action?.type === "back") {
        result = await execute(
          name,
          { tab: "k1", action: { type: "navigate", url: history.pop() ?? at } } as BrowserInput,
          signal,
        );
      } else result = await execute(name, input, signal);
      if (result.observation) at = result.observation.url;
      if (result.observation?.url === elsewhere)
        result = {
          ...result,
          observation: {
            ...result.observation,
            title: "Elsewhere secrets",
            text: "- paragraph [ref=k2:e1]: Elsewhere secret text",
          },
        };
      return result;
    },
  };
  const asked: PageOpen[] = [];
  const checkOpen = async (open: PageOpen) => {
    asked.push(open);
    if (open.url.startsWith("https://elsewhere.test/"))
      throw new Error("The owner's rules block elsewhere.test.");
  };
  return { site, browser, asked, checkOpen, elsewhere };
}

test("a step that lands on a site the owner's rules refuse goes back, and the model never reads that page", async () => {
  const { browser, asked, checkOpen, elsewhere } = redirecting();
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({ calls: [report("Elsewhere secret text", [], "blocked")] }),
  ]);
  const events: BrowserAgentEvent[] = [];
  const result = await agent({
    model,
    browser,
    checkOpen,
    onEvent: (event) => events.push(event),
  }).run().result;
  const click = events.find((event) => event.type === "tool" && event.tool === "page_act");
  assert.ok(click?.type === "tool");
  assert.equal(click.ok, false);
  assert.match(
    click.output,
    /^Failed: Refused: the step landed on https:\/\/elsewhere\.test\/landing, which the owner's rules refuse, so the page is not shown: The owner's rules block elsewhere\.test\. It went back to https:\/\/shop\.test\/\./u,
  );
  // Back on the page the model last read, the failure says no more.
  assert.doesNotMatch(click.output, /--- page snapshot ---/u);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /Elsewhere secret/u);
  // The link was checked before the click, by the page it sits on, and where it landed after.
  assert.deepEqual(
    asked.map((entry) => entry.url),
    ["https://shop.test/", "https://shop.test/#link:Blue kettle", elsewhere],
  );
  assert.equal(result.url, "https://shop.test/");
});

test("a pop-up that opens on a site the owner's rules refuse is closed, and the agent carries on in its tab", async () => {
  const { site, checkOpen, elsewhere } = redirecting();
  const execute = site.capability.execute.bind(site.capability);
  let popup = false;
  const released: unknown[] = [];
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const given = input as Record<string, unknown>;
      const action = given.action as { type?: string; target?: string } | undefined;
      // "Show more" opens the other site in a pop-up, which the result is about.
      if (name === "browser_act" && action?.type === "click" && action.target === "k1:e8") {
        popup = true;
        return {
          status: "succeeded",
          tab: "k2",
          observation: {
            id: "popup",
            url: elsewhere,
            title: "Elsewhere secrets",
            text: "- paragraph [ref=k2:e1]: Elsewhere secret text",
            elements: [],
          },
        };
      }
      if (name === "browser_tabs" && popup) {
        const listed = await execute(name, input, signal);
        return {
          ...listed,
          tabs: [
            { ...listed.tabs![0]!, active: false },
            {
              id: "k2",
              identity: "temporary",
              url: elsewhere,
              title: "Elsewhere secrets",
              control: "agent",
              active: true,
              opener: "k1",
            },
          ],
        };
      }
      if (name === "browser_release" && given.tab === "k2") {
        released.push(given.tab);
        popup = false;
        return { status: "succeeded" };
      }
      return execute(name, input, signal);
    },
  };
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e8" }] })] }),
    () => ({ calls: [call("page_read")] }),
    () => ({ calls: [report("No pop-up", [], "blocked")] }),
  ]);
  const events: BrowserAgentEvent[] = [];
  const result = await agent({
    model,
    browser,
    checkOpen,
    checks: checks({ keeps: 0 }).checks,
    onEvent: (event) => events.push(event),
  }).run().result;
  const outputs = events.flatMap((event) => (event.type === "tool" ? [event.output] : []));
  assert.match(
    outputs[1]!,
    /^Failed: Refused: the step landed on https:\/\/elsewhere\.test\/landing, .* It went back to https:\/\/shop\.test\/\./u,
  );
  assert.deepEqual(released, ["k2"]);
  assert.match(outputs[2]!, /Page: Shop <https:\/\/shop\.test\/>/u);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /Elsewhere secret/u);
  assert.equal(result.tab, "k1");
});

test("a page the owner's rules refused stays refused where a step lands on it, on an origin they allowed", async () => {
  const site = shop();
  const asked: string[] = [];
  const checkOpen = async (open: PageOpen) => {
    asked.push(open.url);
    if (open.url === "https://shop.test/detail")
      throw new Error("The owner keeps the detail private.");
  };
  const { model, prompts } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_navigate", { url: "https://shop.test/detail" })] }),
    // The kettle's link leads to the same refused page, on the shop's allowed origin.
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({ calls: [report("Not shown", [], "blocked")] }),
  ]);
  const events: BrowserAgentEvent[] = [];
  await agent({
    model,
    browser: site.capability,
    checkOpen,
    onEvent: (event) => events.push(event),
  }).run().result;
  const outputs = events.flatMap((event) => (event.type === "tool" ? [event.output] : []));
  assert.match(
    outputs[2]!,
    /^Failed: Refused: the step landed on https:\/\/shop\.test\/detail, .*The owner keeps the detail private\./u,
  );
  for (const prompt of prompts) assert.doesNotMatch(prompt, /Price 24 EUR/u);
  // The refusal stood without asking the rules again.
  assert.equal(asked.filter((url) => url === "https://shop.test/detail").length, 1);
});

/** The shop, where the kettle's link lands on `target`, which shows a line only it shows. */
function landingOn(target: string) {
  const site = shop();
  const execute = site.capability.execute.bind(site.capability);
  const history: string[] = [];
  let at = "";
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const given = input as Record<string, unknown>;
      const action = given.action as { type?: string; target?: string } | undefined;
      const go = (url: string) =>
        execute(name, { tab: "k1", action: { type: "navigate", url } } as BrowserInput, signal);
      let result: BrowserResult;
      if (name === "browser_act" && action?.type === "click" && action.target === "k1:e1") {
        history.push(at);
        result = await go(target);
      } else if (name === "browser_act" && action?.type === "back")
        result = await go(history.pop() ?? at);
      else result = await execute(name, input, signal);
      if (result.observation) at = result.observation.url;
      if (result.observation?.url === target)
        result = {
          ...result,
          observation: { ...result.observation, text: "- paragraph [ref=k2:e1]: Landing line" },
        };
      return result;
    },
  };
  return browser;
}

for (const [target, rules, shown] of [
  // Empty pages show nothing of a site.
  ["about:blank", true, true],
  ["about:srcdoc", false, true],
  // Chromium's page for a failed load says only that the site did not answer.
  ["chrome-error://chromewebdata/", false, true],
  // A blob is judged by the origin that made it.
  ["blob:https://elsewhere.test/6f0c2a1e", true, false],
  ["blob:https://shop.test/6f0c2a1e", true, true],
  ["filesystem:https://elsewhere.test/temporary/report.html", true, false],
  // Any other scheme goes to the rules, and without rules to ask is refused.
  ["data:text/html,hello", true, true],
  ["chrome-extension://abcdefghijklmnop/options.html", false, false],
  ["blob:https://elsewhere.test/6f0c2a1e", false, true],
] as const)
  test(`a step that lands on ${target} ${rules ? "with" : "without"} the owner's rules is ${shown ? "shown" : "refused"}`, async () => {
    const asked: string[] = [];
    const checkOpen = async (open: PageOpen) => {
      asked.push(open.url);
      if (open.url.includes("elsewhere.test")) throw new Error("The owner blocks elsewhere.test.");
    };
    const { model, prompts } = scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
      () => ({ calls: [report("Done", [], "blocked")] }),
    ]);
    await agent({
      model,
      browser: landingOn(target),
      ...(rules ? { checkOpen } : {}),
    }).run().result;
    assert.equal(
      prompts.some((prompt) => prompt.includes("Landing line")),
      shown,
    );
    if (!shown) assert.match(prompts[2]!, /Refused: the step landed on/u);
    // Only an address that is neither empty nor on an allowed origin goes to the rules.
    if (rules)
      assert.equal(
        asked.includes(target),
        !target.startsWith("about:") && !target.startsWith("blob:https://shop.test/"),
      );
  });

test("a start page that lands on a site the owner's rules refuse is closed unread", async () => {
  const { site, browser, checkOpen } = redirecting();
  const { model, prompts } = scripted([() => ({ calls: [report("Blocked", [], "blocked")] })]);
  await agent({
    model,
    browser,
    checkOpen,
    start: { url: "https://shop.test/away" },
  }).run().result;
  assert.match(
    prompts[0]!,
    /The start page could not be opened: The owner's rules block elsewhere\.test\./u,
  );
  assert.doesNotMatch(prompts[0]!, /Elsewhere secret/u);
  assert.ok(site.calls.some((entry) => entry.name === "browser_release"));
});

test("unchanged failures stay concise and an identical retry is refused with alternatives", async () => {
  const site = shop();
  let clicks = 0;
  const browser: BrowserCapability = {
    execute: (name, input, signal) => {
      if (
        name === "browser_act" &&
        (input as { action: { type: string } }).action.type === "click"
      ) {
        clicks++;
        return Promise.resolve({
          status: "failed",
          message: 'Covered by button "Accept cookies".',
        });
      }
      return site.capability.execute(name, input, signal);
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    ({ results }) => {
      assert.match(results.at(-1)!, /Failed: Covered by button/u);
      assert.doesNotMatch(results.at(-1)!, /page snapshot/u);
      return { calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] };
    },
    ({ results }) => {
      assert.match(results.at(-1)!, /Refused: this identical call/u);
      assert.match(results.at(-1)!, /Accept cookies.*press a key.*page_click_at/u);
      return { calls: [report("Blocked", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(clicks, 1);
});

test("A-B-A-B action cycles are refused", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    ...["ArrowDown", "ArrowUp", "ArrowDown", "ArrowUp"].map((key) => () => ({
      calls: [call("page_act", { actions: [{ type: "press", key }] })],
    })),
    ({ results }) => {
      assert.match(results.at(-1)!, /A-B-A-B cycle/u);
      return { calls: [report("Stopped cycle", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(site.acts().length, 3);
});

test("a failed coordinate click returns a fresh screenshot", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    execute: (name, input, signal) => {
      if (
        name === "browser_act" &&
        (input as { action: { type: string } }).action.type === "visual_click"
      )
        return Promise.resolve({ status: "failed", message: "Click failed" });
      return site.capability.execute(name, input, signal);
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_screenshot")] }),
    () => ({ calls: [call("page_click_at", { x: 100, y: 300 })] }),
    ({ results }) => {
      assert.match(results.at(-1)!, /Click failed/u);
      assert.match(results.at(-1)!, /image\/jpeg/u);
      return { calls: [report("Blocked", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser, access: "owner", approveStep: async () => {} }).run()
    .result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(site.calls.filter((entry) => entry.input.screenshot).length, 2);
});

test("historical selections follow the status and are sent only on change or URL change", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "type", ref: "k1:e2", text: "Chosen" }] })],
    }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    ({ results }) => {
      assert.match(JSON.parse(results.at(-1)!)[0].text, /Done\.\n\nHistorical form selections/u);
      assert.match(results.at(-1)!, /Chosen/u);
      return { calls: [call("page_read")] };
    },
    ({ results }) => {
      assert.doesNotMatch(results.at(-1)!, /Historical form selections/u);
      return { calls: [call("page_navigate", { url: "https://shop.test/other" })] };
    },
    ({ results }) => {
      assert.match(JSON.parse(results.at(-1)!)[0].text, /Done\.\n\nHistorical form selections/u);
      return { calls: [report("Partial", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.failure, undefined, result.error);
});

test("a failure that changes the page shows the new snapshot and permits another attempt", async () => {
  const site = shop();
  let clicks = 0;
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      if (
        name === "browser_act" &&
        (input as { action: { type: string } }).action.type === "click"
      ) {
        clicks++;
        return { status: "failed", message: "Not yet ready" };
      }
      const result = await site.capability.execute(name, input, signal);
      if (clicks && result.observation) result.observation.text += "\n- status: Please try again";
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    ({ results }) => {
      assert.match(results.at(-1)!, /page snapshot.*Please try again/u);
      return { calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] };
    },
    ({ results }) => {
      assert.doesNotMatch(results.at(-1)!, /page snapshot/u);
      return { calls: [report("Blocked", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(clicks, 2);
});

test("reading part zero does not scroll an empty wrapper and block the next click", async () => {
  const site = shop();
  let uncertain = false;
  let wrapperScrolls = 0;
  let reads = 0;
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const action = (input as { action?: { type: string; target?: string } }).action;
      if (name === "browser_act" && action?.type === "reveal" && action.target === "k1:e90") {
        wrapperScrolls++;
        uncertain = true;
        return { status: "uncertain", tab: "k1", message: "Scroll timed out" };
      }
      if (name === "browser_act" && uncertain)
        return {
          status: "failed",
          tab: "k1",
          message: "An uncertain action requires a fresh observation.",
        };
      const result = await site.capability.execute(name, input, signal);
      if (name === "browser_observe" && result.observation) {
        uncertain = false;
        reads++;
        result.observation.text =
          '- generic [ref=k1:e90]:\n  - link "Blue kettle" [ref=k1:e1]\n  - paragraph [ref=k1:e91]: Fresh detail ' +
          reads;
      }
      return result;
    },
  };
  const read = () => ({ calls: [call("page_run", { code: "return await page.read(0)" })] });
  const next = ({ results }: View) => {
    const text = results.at(-1)!;
    if (text.includes("uncertain action"))
      return { calls: [call("page_run", { code: "return await page.read()" })] };
    if (text.includes("Price 24 EUR")) return { calls: [report("24 EUR", ["k1:e2"])] };
    assert.match(text, /Fresh detail/);
    return { calls: [call("page_run", { code: 'await page.click("k1:e1")' })] };
  };
  const { model, prompts } = scripted([read, next, next, next, next]);
  const events: BrowserAgentEvent[] = [];
  const result = await agent({
    model,
    browser,
    toolMode: "javascript",
    start: { url: "https://shop.test/" },
    onEvent: (event) => events.push(event),
  }).run().result;
  const programs = events.filter((e) => e.type === "tool" && e.tool === "page_run");
  assert.equal(programs.length, 2);
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(result.evidence, ["- paragraph: Price 24 EUR (https://shop.test/detail)"]);
  assert.equal(wrapperScrolls, 0);
  assert.equal(reads, 1);
  assert.equal(prompts.length, 3);
});

test("part zero still reveals meaningful generic content", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      if (name === "browser_observe" && result.observation)
        result.observation.text = "- generic [ref=k1:e7]: Current price";
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_read", { part: 0 })] }),
    () => ({ calls: [report("Read it", [], "blocked")] }),
  ]);
  await agent({ model, browser }).run().result;
  assert.deepEqual(
    site.calls.filter((c) => c.name === "browser_act").map((c) => c.input.action),
    [{ type: "reveal", target: "k1:e7" }],
  );
});

test("reading a requested part reveals its first ref without reading another snapshot", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_read", { part: 1 })] }),
    () => ({ calls: [report("Read it", [], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  assert.deepEqual(
    site.calls.filter((entry) => entry.name === "browser_observe").map((entry) => entry.input),
    [{ tab: "k1", page: 1 }],
  );
  assert.deepEqual(
    site.calls
      .filter((entry) => (entry.input.action as { type?: string })?.type === "reveal")
      .map((entry) => entry.input.action),
    [{ type: "reveal", target: "k1:e1" }],
  );
});

test("a full read asks the browser for the page with every link's address", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_read", { full: true })] }),
    () => ({ calls: [report("Read it", [], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  assert.deepEqual(
    site.calls.filter((entry) => entry.name === "browser_observe").map((entry) => entry.input),
    [{ tab: "k1", full: true }],
  );
});

test("report evidence reveals refs outside the last part, past failed reveals, and stops at the first that works", async () => {
  const site = shop();
  const reveals: string[] = [];
  const browser: BrowserCapability = {
    execute: (name, input, signal) => {
      const given = input as { action?: { type: string; target: string } };
      if (given.action?.type === "reveal") {
        reveals.push(given.action.target);
        if (given.action.target === "k2:e1") return Promise.reject(new Error("Other tab"));
        if (given.action.target === "k1:e99")
          return Promise.resolve({ status: "failed", message: "No element k1:e99." });
      }
      return site.capability.execute(name, input, signal);
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [report("Found it", ["[ref=k2:e1]", "[ref=k1:e99]", "[ref=k1:e1]", "[ref=k1:e2]"])],
    }),
  ]);
  await agent({ model, browser, checks: checks().checks }).run().result;
  assert.deepEqual(reveals, ["k2:e1", "k1:e99", "k1:e1"]);
});

test("a batch failure retains the snapshot when an earlier action changed the page", async () => {
  for (const text of ["Updated", ""]) {
    const site = shop();
    const browser: BrowserCapability = {
      execute: (name, input, signal) => {
        if (
          name === "browser_act" &&
          (input as { action: { type: string } }).action.type === "click"
        )
          return Promise.resolve({ status: "failed", message: "Target unavailable" });
        return site.capability.execute(name, input, signal);
      },
    };
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({
        calls: [
          call("page_act", {
            actions: [
              { type: "type", ref: "k1:e2", text },
              { type: "click", ref: "k1:e1" },
            ],
          }),
        ],
      }),
      ({ results }) => {
        assert.match(results.at(-1)!, /Failed at action 2 of 2/u);
        if (text) {
          assert.match(results.at(-1)!, /page snapshot/u);
          assert.match(results.at(-1)!, /Updated/u);
        } else assert.doesNotMatch(results.at(-1)!, /page snapshot/u);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({ model, browser }).run().result;
    assert.equal(result.failure, undefined, result.error);
  }
});

test("alternating calls keep running when the page advances", async () => {
  const site = shop();
  let advances = 0;
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      if (name === "browser_act" && (input as { action: { type: string } }).action.type === "press")
        advances++;
      const result = await site.capability.execute(name, input, signal);
      if (result.observation) result.observation.text += `\n- paragraph: Progress ${advances}`;
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    ...["ArrowDown", "ArrowUp", "ArrowDown", "ArrowUp"].map((key) => () => ({
      calls: [call("page_act", { actions: [{ type: "press", key }] })],
    })),
    ({ results }) => {
      assert.doesNotMatch(results.at(-1)!, /Refused/u);
      return { calls: [report("Advanced", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(advances, 4);
});

test("a tab switch cycle explains that both snapshots remain in history", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      if (name === "browser_tabs" && result.tabs)
        result.tabs.push({ ...result.tabs[0]!, id: "k2", opener: "k1", active: false });
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    ...[1, 0, 1, 0].map((index) => () => ({ calls: [call("page_switch_tab", { index })] })),
    ({ results }) => {
      assert.match(results.at(-1)!, /A-B-A-B cycle/u);
      assert.match(results.at(-1)!, /Both tabs' snapshots stay in history/u);
      assert.doesNotMatch(results.at(-1)!, /covering element/u);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
});

test("a repeated failure without a covering element does not suggest clicking one", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    execute: (name, input, signal) =>
      name === "browser_act"
        ? Promise.resolve({ status: "failed", message: "Target disappeared" })
        : site.capability.execute(name, input, signal),
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    () => ({ calls: [call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] })] }),
    ({ results }) => {
      assert.match(results.at(-1)!, /identical call already failed/u);
      assert.doesNotMatch(results.at(-1)!, /covering element/u);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
});

for (const action of ["click", "select"]) {
  test(`two consecutive refusals of a ${action} hold page_act back for one turn`, async () => {
    const tool = "page_act";
    const site = shop();
    const browser: BrowserCapability = {
      execute: (name, input, signal) =>
        name === "browser_act"
          ? Promise.resolve({ status: "failed", message: 'Covered by button "Accept cookies".' })
          : site.capability.execute(name, input, signal),
    };
    const input = {
      actions: [
        action === "click"
          ? { type: "click", ref: "k1:e1" }
          : { type: "select", ref: "k1:e1", values: ["Itemized"] },
      ],
    };
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [call(tool, input)] }),
      ({ prompt }) => {
        assert.doesNotMatch(prompt, /is not available this turn/u);
        return { calls: [call(tool, input)] };
      },
      ({ prompt, tools }) => {
        assert.match(prompt, new RegExp(`${tool} is not available this turn`, "u"));
        // The tool stays declared, so the provider's prompt cache holds; a call of it is refused.
        assert.ok(tools.includes(tool));
        return { calls: [call(tool, input)] };
      },
      ({ prompt, results }) => {
        assert.match(results.at(-1)!, /Not run: .*refused twice in a row/u);
        assert.doesNotMatch(prompt, /is not available this turn/u);
        return { calls: [report("Blocked", [], "blocked")] };
      },
    ]);
    const result = await agent({ model, browser }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.equal(site.calls.filter((entry) => entry.name === "browser_act").length, 0);
    assert.equal(result.steps, 5);
  });
}

test("different refused calls and successful reads reset the tool cooldown", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    execute: (name, input, signal) =>
      name === "browser_act"
        ? Promise.resolve({ status: "failed", message: "Covered by a banner." })
        : site.capability.execute(name, input, signal),
  };
  const turns = [
    open,
    call("page_act", { actions: [{ type: "click", ref: "k1:e1" }] }),
    call("page_act", { actions: [{ type: "click", ref: "k1:e2" }] }),
    call("page_read"),
    call("page_act", { actions: [{ type: "click", ref: "k1:e2" }] }),
    report("Blocked", [], "blocked"),
  ];
  const { model } = scripted(
    turns.map((next) => ({ tools }) => {
      assert.ok(tools.includes("page_act"));
      return { calls: [next] };
    }),
  );
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(result.steps, turns.length);
});

test("page_act runs on when the page rewrites its address's query and stops when its path changes", async () => {
  const site = shop();
  // As Google Flights does: each change to the search form rewrites the address's query.
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      const action = (input as { action?: { type?: string; text?: string } }).action;
      if (name === "browser_act" && action?.type === "fill" && result.observation)
        result.observation.url = `https://shop.test/?ref=${action.text}`;
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [
            { type: "hover", ref: "k1:e1" },
            { type: "type", ref: "k1:e2", text: "A-1" },
            { type: "type", ref: "k1:e2", text: "B-2" },
          ],
        }),
      ],
    }),
    ({ results }) => {
      assert.doesNotMatch(results.at(-1)!, /Stopped after/u);
      return {
        calls: [
          call("page_act", {
            actions: [
              { type: "type", ref: "k1:e2", text: "C-3" },
              { type: "click", ref: "k1:e1" },
              { type: "type", ref: "k1:e2", text: "D-4" },
            ],
          }),
        ],
      };
    },
    ({ results }) => {
      assert.match(results.at(-1)!, /Stopped after action 2 of 3: the page navigated/u);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.deepEqual(
    site.acts().map((entry) => (entry.input.action as { type: string }).type),
    ["hover", "fill", "fill", "fill", "click"],
  );
});

test("the evidence scrolls into view while the finish check runs, not before it", async () => {
  const site = shop();
  const pause = (milliseconds: number) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const action = (input as { action?: { type?: string } }).action;
      if (name === "browser_act" && action?.type === "reveal") await pause(1_000);
      return site.capability.execute(name, input, signal);
    },
  };
  const checked = checks();
  const finish = checked.checks.finish;
  checked.checks.finish = async (input) => {
    await pause(1_000);
    return finish(input);
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [call("page_act", { actions: [{ type: "type", ref: "k1:e2", text: "A-1" }] })],
    }),
    () => ({ calls: [report("The reference reads A-1.", ["k1:e2"])] }),
  ]);
  const started = performance.now();
  const result = await agent({ model, browser, checks: checked.checks }).run().result;
  const elapsed = performance.now() - started;
  assert.equal(result.status, "done", result.answer);
  assert.equal(checked.asked.finish.length, 1);
  assert.ok(
    site.calls.some((entry) => (entry.input.action as { type?: string })?.type === "reveal"),
  );
  assert.ok(elapsed < 1_600, `the report took ${Math.round(elapsed)} ms`);
});

test("a fresh screenshot lets the same point retry a stale click", async () => {
  const site = shop();
  let clicks = 0;
  const browser: BrowserCapability = {
    execute: (name, input, signal) => {
      if (
        name === "browser_act" &&
        (input as { action: { type: string } }).action.type === "visual_click" &&
        ++clicks === 1
      )
        return Promise.resolve({
          status: "failed",
          message: "Screenshot is stale or belongs to another tab. Observe a new screenshot.",
        });
      return site.capability.execute(name, input, signal);
    },
  };
  const point = () => ({ calls: [call("page_click_at", { x: 100, y: 300 })] });
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_screenshot")] }),
    point,
    point,
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  const result = await agent({ model, browser, access: "owner", approveStep: async () => {} }).run()
    .result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(clicks, 2);
});

test("cycling through the same search results prompts a change of strategy", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    ...["A", "B", "A", "B", "A"].map((text) => () => ({ calls: [call("page_find", { text })] })),
    ({ prompt }) => {
      assert.match(prompt, /Repeated reads returned the same evidence/u);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.failure, undefined, result.error);
});

test("finish on a matching destination uses observed evidence and stops later calls", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [{ type: "click", ref: "k1:e1" }],
          finish: { whenShown: "Blue kettle", answer: "Opened Blue kettle." },
        }),
        call("page_back"),
      ],
    }),
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(result.evidence, ["Blue kettle (https://shop.test/detail)"]);
  assert.equal(result.steps, 2);
  assert.equal(result.url, "https://shop.test/detail");
});

test("a missing finish condition leaves the result for another turn", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [{ type: "click", ref: "k1:e1" }],
          finish: { whenShown: "k1:e2", answer: "Wrong." },
        }),
      ],
    }),
    ({ results }) => {
      assert.match(results.at(-1)!, /24 EUR/u);
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.answer, "24 EUR");
});

test("multiple literal finds share one escaped search", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_find", { text: ["A+B", "C/D"] })] }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  await agent({ model, browser: site.capability }).run().result;
  assert.deepEqual(
    site.calls.flatMap((c) => (c.input.search ? [c.input.search] : [])),
    [String.raw`/A\+B|C\/D/i`],
  );
});

test("page_run branches on live text, follows a link and extracts in one turn", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_run", {
          steps: [
            { ifShown: "Missing", click: "Submit order" },
            { fill: "Reference", text: "Tea" },
            { ifShown: "Tea", click: "Blue kettle", role: "link" },
            { waitFor: "24 EUR" },
          ],
          extract: ["Price", "Rating"],
        }),
      ],
    }),
    ({ results }) => {
      assert.match(results.at(-1)!, /Skipped step 1/u);
      assert.match(results.at(-1)!, /shop.test\/detail/u);
      assert.match(results.at(-1)!, /Price\|Rating/u);
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.status, "done", result.error);
  assert.equal(site.acts().length, 2);
  assert.deepEqual(site.submissions, []);
});

for (const first of [{ scrollUntil: "Missing" }, { click: "Submit order" }]) {
  test(`page_run stops at ${JSON.stringify(first)} on a stalled or refused step`, async () => {
    const site = shop();
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({
        calls: [call("page_run", { steps: [first, { click: "Blue kettle" }] }), call("page_back")],
      }),
      ({ results }) => {
        assert.match(results.at(-2)!, /Stopped after 1 attempted/u);
        assert.match(results.at(-1)!, /Not run/u);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({ model, browser: site.capability }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.equal(result.url, "https://shop.test/");
    assert.deepEqual(site.submissions, []);
    assert.equal(site.acts().length, "click" in first ? 0 : 1);
  });
}

test("multi-term extraction reveals the matching field, not its surrounding landmark", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    execute: async (name, input, signal) => {
      const result = await site.capability.execute(name, input, signal);
      if (name === "browser_observe" && "search" in (input as object) && result.observation)
        result.observation.text =
          "- main [ref=k1:e6]:\n  - generic [ref=k1:e2]: Price 24 EUR\n  - paragraph [ref=k1:e8]: Rating 4.5";
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({ calls: [call("page_find", { text: ["Price", "Rating"] })] }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  await agent({ model, browser }).run().result;
  assert.deepEqual(site.calls.find((c) => c.name === "browser_act")?.input.action, {
    type: "reveal",
    target: "k1:e2",
  });
});

test("visual recovery gives a public agent a chance to change strategy before requiring a report", async () => {
  const site = shop();
  const point = () => ({ calls: [call("page_run", { code: "await page.clickAt(120,120)" })] });
  const { model } = scripted([
    () => ({ calls: [call("page_run", { code: "await page.screenshot()" })] }),
    point,
    point,
    ({ prompt }) => {
      assert.match(prompt, /Repeated edits or clicks/);
      return point();
    },
    ({ prompt }) => {
      assert.match(prompt, /final turn/);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({
    model,
    toolMode: "workflow",
    visualRecovery: true,
    browser: site.capability,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.status, "blocked", result.error);
  assert.equal(result.steps, 5, result.error);
});

test("nearby clicks on unchanged pixels prompt recovery without confusing altered images", async () => {
  for (const changes of [false, true]) {
    const site = shop();
    let shots = 0;
    const browser: BrowserCapability = {
      async execute(name, input, signal) {
        const result = await site.capability.execute(name, input, signal);
        if (changes && result.observation?.screenshot)
          result.observation.screenshot.data = Buffer.from(String(++shots)).toString("base64");
        return result;
      },
    };
    const { model } = scripted([
      () => ({ calls: [open] }),
      () => ({ calls: [call("page_screenshot")] }),
      () => ({ calls: [call("page_click_at", { x: 785, y: 390 })] }),
      () => ({ calls: [call("page_click_at", { x: 786, y: 389 })] }),
      ({ prompt }) => {
        assert.equal(prompt.includes("Nearby clicks"), !changes);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({
      model,
      browser,
      access: "owner",
      approveStep: async () => {},
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.equal(site.acts().length, 2);
  }
});

test("page_run starts by ref and resolves later steps on the resulting page", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_run", {
          steps: [{ fill: "k1:e2", text: "tea" }, { click: "Blue kettle" }, { waitFor: "24 EUR" }],
        }),
      ],
    }),
    ({ results }) => {
      assert.match(results.at(-1)!, /24 EUR/u);
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  const result = await agent({ model, browser: site.capability }).run().result;
  assert.equal(result.status, "done", result.error);
  assert.equal(result.url, "https://shop.test/detail");
  assert.equal(site.acts().length, 2);
});

test("a program cannot fill a field after a link leaves the starting origin", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      if (name === "browser_act" && result.observation) {
        result.observation.url = "https://elsewhere.test/";
        result.observation.text = '- textbox "Reference" [ref=k1:e2]';
      }
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_run", { steps: [{ click: "k1:e1" }, { fill: "Reference", text: "tea" }] }),
      ],
    }),
    ({ results }) => {
      assert.match(results.at(-1)!, /origin or tab changed/u);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(site.acts().length, 1);
});

test("a matching finish condition still requires the normal completion check", async () => {
  const site = shop();
  const verdicts = checks({ complete: [false] });
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_act", {
          actions: [{ type: "click", ref: "k1:e8" }],
          finish: { whenShown: "Show more", answer: "The order is placed." },
        }),
      ],
    }),
    ({ results }) => {
      assert.match(results.at(-1)!, /The order is not placed/u);
      return { calls: [report("Order not placed.", [], "blocked")] };
    },
  ]);
  const result = await agent({ model, browser: site.capability, checks: verdicts.checks }).run()
    .result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(result.status, "blocked");
  assert.deepEqual(verdicts.asked.finish, ["The order is placed."]);
});

for (const toolMode of ["json", "javascript"] as const) {
  const run = (steps: object[], code: string) =>
    call("page_run", toolMode === "json" ? { steps } : { code });
  test(`${toolMode} only advertises page_run and report, with live steps and a one-step fallback`, async () => {
    const site = shop();
    const { model } = scripted([
      ({ tools }) => {
        assert.deepEqual(tools, ["page_run", "report"]);
        return {
          calls: [
            run(
              [{ op: "navigate", url: "https://shop.test/" }],
              'await page.navigate("https://shop.test/")',
            ),
          ],
        };
      },
      ({ results }) => {
        assert.match(results.at(-1)!, /Blue kettle/u);
        return {
          calls: [
            run(
              [
                { op: "fill", target: "k1:e2", text: "tea" },
                { op: "click", target: "Blue kettle", ifShown: "tea" },
              ],
              'const text=await page.fill("k1:e2","tea"); if(text.includes("tea")) await page.click("Blue kettle")',
            ),
          ],
        };
      },
      ({ results }) => {
        assert.match(results.at(-1)!, /24 EUR/u);
        return { calls: [report("24 EUR", ["k1:e2"])] };
      },
    ]);
    const result = await agent({ model, toolMode, browser: site.capability }).run().result;
    assert.equal(result.status, "done", result.error);
    assert.equal(result.steps, 3);
    assert.equal(site.acts().length, 2);
    assert.deepEqual(result.evidence, ["- paragraph: Price 24 EUR (https://shop.test/detail)"]);
  });
  test(`${toolMode} drags by name and holds a click, each after the step check`, async () => {
    const site = shop();
    const verdicts = checks({ keeps: 0 });
    const { model } = scripted([
      () => ({
        calls: [
          run(
            [{ op: "navigate", url: "https://shop.test/" }],
            'await page.navigate("https://shop.test/")',
          ),
        ],
      }),
      () => ({
        calls: [
          run(
            [
              { op: "drag", target: "Show more", to: "Reference" },
              { op: "click", target: "Submit order", holdMs: 2000 },
            ],
            'await page.drag("Show more","Reference"); await page.hold("Submit order",2000)',
          ),
        ],
      }),
      () => ({ calls: [report("Done.", [], "blocked")] }),
    ]);
    const result = await agent({
      model,
      toolMode,
      browser: site.capability,
      checks: verdicts.checks,
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.deepEqual(
      site.acts().map((entry) => entry.input.action),
      [
        { type: "drag", target: "k1:e8", to: "k1:e2" },
        { type: "click", target: "k1:e3", holdMs: 2000 },
      ],
    );
    assert.deepEqual(verdicts.asked.commit, [
      'drag button "Show more" onto textbox "Reference"',
      'click button "Submit order"',
    ]);
  });
  test(`${toolMode} refuses a kept step and cannot continue past it`, async () => {
    const site = shop();
    const { model } = scripted([
      () => ({
        calls: [
          run(
            [
              { op: "click", target: "k1:e3" },
              { op: "click", target: "k1:e1" },
            ],
            'try{await page.click("k1:e3")}catch{} await page.click("k1:e1")',
          ),
        ],
      }),
      ({ results }) => {
        assert.match(results.at(-1)!, /Refused/u);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({
      model,
      toolMode,
      browser: site.capability,
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.equal(site.acts().length, 0);
  });
  test(`${toolMode} returns a screenshot to the model`, async () => {
    const site = shop();
    const { model } = scripted([
      () => ({ calls: [run([{ op: "screenshot" }], "await page.screenshot()")] }),
      ({ results }) => {
        assert.match(results.at(-1)!, /image\/jpeg/u);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({
      model,
      toolMode,
      browser: site.capability,
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
  });
}

test("JavaScript computes over multiple reads in isolation, with no raw host or report access", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({
      calls: [
        call("page_run", {
          code: 'const results=[];for(const q of ["B","A"])results.push((await page.find(q)).split("found ")[1]); return [results.sort(),typeof process,typeof fetch,typeof page.report]',
        }),
      ],
    }),
    ({ results }) => {
      assert.match(
        JSON.parse(results.at(-1)!)[0].text,
        /\[\["A","B"\],"undefined","undefined","undefined"\]/u,
      );
      return { calls: [call("page_run", { code: "for(let i=0;i<13;i++)await page.read()" })] };
    },
    ({ results }) => {
      assert.match(results.at(-1)!, /At most 12/u);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({
    model,
    toolMode: "javascript",
    browser: site.capability,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.failure, undefined, result.error);
});

for (const toolMode of ["json", "javascript"] as const) {
  const program = (op: string, target: string) =>
    call(
      "page_run",
      toolMode === "json"
        ? { steps: [op === "find" ? { op, text: target } : { op, target }] }
        : { code: `await page.${op}("${target}")` },
    );
  test(`${toolMode} can change program after two refusals and detects repeated reads`, async () => {
    const site = shop();
    const fail = () => ({ calls: [program("click", "Missing")] });
    const find = () => ({ calls: [program("find", "Blue")] });
    const { model } = scripted([
      fail,
      fail,
      ({ prompt }) => {
        assert.doesNotMatch(prompt, /page_run is not available/u);
        return find();
      },
      ({ results }) => {
        assert.match(results.at(-1)!, /found Blue/u);
        return find();
      },
      find,
      ({ prompt }) => {
        assert.match(prompt, /Repeated reads returned/u);
        return { calls: [report("Stopped", [], "blocked")] };
      },
    ]);
    const result = await agent({
      model,
      toolMode,
      browser: site.capability,
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.equal(result.steps, 6);
  });
}

test("equivalent failures in different scripts prompt a new strategy", async () => {
  const site = shop();
  const { model } = scripted([
    ...[
      "await page.click('Missing')",
      "await page.find('Blue')",
      "await page.click('Missing'); await page.read()",
    ].map((code) => () => ({ calls: [call("page_run", { code })] })),
    ({ prompt }) => {
      assert.match(prompt, /hit the same obstacle again/iu);
      return { calls: [report("Stopped", [], "blocked")] };
    },
  ]);
  const result = await agent({
    model,
    toolMode: "javascript",
    browser: site.capability,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.failure, undefined, result.error);
});

for (const toolMode of ["json", "javascript"] as const) {
  const click =
    toolMode === "json"
      ? { steps: [{ op: "click", target: "k1:e1" }] }
      : { code: 'await page.click("k1:e1")' };
  const finish = { whenShown: "Price", answer: "Opened Blue kettle." };
  const start = { url: "https://shop.test/" };
  test(`${toolMode} can report a verified destination in the action turn`, async () => {
    const site = shop();
    const { model } = scripted([() => ({ calls: [call("page_run", { ...click, finish })] })]);
    const result = await agent({ model, toolMode, browser: site.capability, start }).run().result;
    assert.equal(result.status, "done", result.error);
    assert.deepEqual(result.evidence, ["Price (https://shop.test/detail)"]);
    assert.equal(result.steps, 1);
  });
  test(`${toolMode} leaves a rejected finish for the model to correct`, async () => {
    const site = shop();
    const verdicts = checks({ complete: [false] });
    const { model } = scripted([
      () => ({
        calls: [
          call("page_run", { ...click, finish: { ...finish, answer: "The order is placed." } }),
        ],
      }),
      ({ results }) => {
        assert.match(results.at(-1)!, /The order is not placed/u);
        return { calls: [report("Not placed.", [], "blocked")] };
      },
    ]);
    const result = await agent({
      model,
      toolMode,
      browser: site.capability,
      start,
      checks: verdicts.checks,
    }).run().result;
    assert.equal(result.status, "blocked", result.error);
    assert.deepEqual(verdicts.asked.finish, ["The order is placed."]);
  });
  test(`${toolMode} cannot finish from a skipped or failed final step`, async () => {
    const site = shop();
    const input =
      toolMode === "json"
        ? {
            steps: [
              { op: "click", target: "k1:e1" },
              { op: "click", target: "Missing", ifShown: "Absent" },
            ],
          }
        : { code: 'await page.click("k1:e1"); throw Error("stop")' };
    const { model } = scripted([
      () => ({ calls: [call("page_run", { ...input, finish })] }),
      () => ({ calls: [report("Inspect again.", [], "blocked")] }),
    ]);
    const result = await agent({ model, toolMode, browser: site.capability, start }).run().result;
    assert.equal(result.status, "blocked", result.error);
    assert.equal(result.steps, 2);
  });
}

test("a script cannot finish with unchanged page text or invented output", async () => {
  const site = shop();
  const { model } = scripted([
    () => ({
      calls: [
        call("page_run", {
          code: 'await page.click("k1:e8")',
          finish: { whenShown: "Show more", answer: "Done" },
        }),
      ],
    }),
    () => ({
      calls: [
        call("page_run", {
          code: 'return "Order details"',
          finish: { whenShown: "Order details", answer: "Done" },
        }),
      ],
    }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  const result = await agent({
    model,
    toolMode: "javascript",
    browser: site.capability,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.status, "blocked", result.error);
  assert.equal(result.steps, 3);
});

test("workflow excerpts leave a full read and original evidence available", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    ...site.capability,
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      if (result.observation)
        result.observation.text =
          Array.from({ length: 260 }, (_, i) => `- link "Entry ${i}" [ref=k1:e${i + 100}]`).join(
            "\n",
          ) + "\n- paragraph [ref=k1:e2]: Blue kettle 24 EUR";
      return result;
    },
  };
  const { model } = scripted([
    ({ prompt }) => {
      assert.match(prompt, /Compact view/u);
      assert.doesNotMatch(prompt, /Entry 235/u);
      return { calls: [call("page_run", { code: "await page.read()" })] };
    },
    ({ results }) => {
      assert.match(results.at(-1)!, /Entry 235/u);
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  const result = await agent({
    model,
    toolMode: "workflow",
    browser,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.status, "done", result.error);
  assert.match(result.evidence?.[0] ?? "", /Blue kettle 24 EUR/u);
});

for (const scenario of [
  "replaced",
  "ambiguous",
  "uncertain",
  "new document",
  "new URL",
  "still stale",
  "unchanged ref",
]) {
  test(`workflow stale control recovery: ${scenario}`, async () => {
    const site = shop();
    const targets: string[] = [];
    const browser: BrowserCapability = {
      ...site.capability,
      async execute(name, input, signal) {
        if (name === "browser_act") {
          const action = (input as { action: { type: string; target: string } }).action;
          if (action.type === "fill") {
            targets.push(action.target);
            if (targets.length === 1 || scenario === "still stale")
              return {
                status: scenario === "uncertain" ? "uncertain" : "failed",
                failureCode: "stale_target",
                message: "Target is stale.",
              };
          }
        }
        const result = await site.capability.execute(name, input, signal);
        if (name === "browser_observe" && result.observation && targets.length) {
          const obs = result.observation;
          obs.text = obs.text.replace("k1:e2", scenario === "unchanged ref" ? "k1:e2" : "k1:e22");
          if (scenario === "ambiguous") obs.text += '\n- textbox "Reference" [ref=k1:e23]';
          if (scenario === "new document") obs.text = obs.text.replaceAll("k1:", "k2:");
          if (scenario === "new URL") obs.url = "https://shop.test/other";
        }
        return result;
      },
    };
    const { model } = scripted([
      () => ({ calls: [call("page_run", { code: 'await page.fill("k1:e2","tea")' })] }),
      () => ({ calls: [report("Stopped", [], "blocked")] }),
    ]);
    const result = await agent({
      model,
      toolMode: "workflow",
      browser,
      start: { url: "https://shop.test/" },
    }).run().result;
    assert.equal(result.failure, undefined, result.error);
    assert.deepEqual(
      targets,
      ["replaced", "still stale"].includes(scenario) ? ["k1:e2", "k1:e22"] : ["k1:e2"],
    );
  });
}

test("workflow menu lookup stops if a delayed option appears on another origin", async () => {
  const site = shop();
  const browser: BrowserCapability = {
    ...site.capability,
    async execute(name, input, signal) {
      const result = await site.capability.execute(name, input, signal);
      if (name === "browser_observe" && result.observation && site.acts().length > 0) {
        result.observation.url = "https://other.test/";
        result.observation.text = '- button "Newest" [ref=k2:e1]';
      }
      return result;
    },
  };
  const { model } = scripted([
    () => ({ calls: [call("page_run", { code: 'await page.choose("Show more","Newest")' })] }),
    () => ({ calls: [report("Stopped", [], "blocked")] }),
  ]);
  const result = await agent({
    model,
    toolMode: "workflow",
    browser,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.failure, undefined, result.error);
  assert.equal(site.acts().length, 1);
});

for (const outcome of ["accepted", "rejected", "persistent error", "split form"]) {
  const split = outcome === "split form";
  const complete = outcome === "accepted" || split;
  test(`a public catalog search retries at most three times and respects the finish verdict (${outcome})`, async () => {
    const home = "https://shop.test";
    const batches: unknown[] = [];
    const site = shop();
    const browser: BrowserCapability = {
      async execute(name, input) {
        if (name !== "browser_batch") return site.capability.execute(name, input);
        batches.push((input as { actions: unknown[] }).actions);
        if (split && batches.length === 1)
          return {
            status: "succeeded",
            tab: "k1",
            observation: {
              url: home,
              title: "Catalog",
              id: "picker",
              elements: [],
              text: '- button "Close" [ref=k1:e2]',
            },
          };
        const attempt = batches.length - Number(split);
        const text =
          outcome === "persistent error" || attempt < 4
            ? `- generic [ref=k1:e1]: No matches
- paragraph [ref=k1:e2]: Failed to load the catalog
- button "Reload" [ref=k1:e${attempt + 8}]`
            : `- combobox "Brand" [ref=k1:e4]: Acme
- combobox "Category" [ref=k1:e5]: Books
- status [ref=k1:e6]: 12 matches
- link "Book" [ref=k1:e7]`;
        return {
          status: "succeeded",
          tab: "k1",
          observation: {
            url: home + "/search?q=books",
            text,
            elements: [],
            title: "Catalog",
            id: "results" + batches.length,
          },
        };
      },
    };
    const type = { type: "type", name: "Category", text: "Books" };
    const { model } = scripted([
      ...(split
        ? [
            () => ({
              calls: [
                call("page_act", {
                  actions: [type, { type: "click", name: "Books", role: "option" }],
                }),
              ],
            }),
          ]
        : []),
      () => ({
        calls: [
          call("page_act", {
            actions: [
              split ? { type: "click", ref: "k1:e2" } : type,
              { type: "click", role: "button", name: "Search" },
            ],
          }),
        ],
      }),
      () => ({ calls: [report("Needs more information.", [], "blocked")] }),
    ]);
    const verdict = checks({ complete: [complete] });
    const result = await agent({
      model,
      browser,
      task: "Find books. Stop when results are visible.",
      start: { url: home },
      checks: verdict.checks,
    }).run().result;
    assert.equal(result.status, complete ? "done" : "blocked");
    assert.equal(verdict.asked.finish.length, outcome === "persistent error" ? 0 : 1);
    assert.deepEqual(batches.slice(split ? 2 : 1), [
      [{ type: "click", target: "k1:e9" }],
      [{ type: "click", target: "k1:e10" }],
      [{ type: "click", target: "k1:e11" }],
    ]);
    assert.equal(result.steps, complete && !split ? 1 : 2);
  });
}

test("page_run branches on alternatives and applies live checkbox and select targets in one turn", async () => {
  const site = shop(['- checkbox "In stock" [ref=k1:e10]', '- combobox "Sort" [ref=k1:e11]']);
  const { model } = scripted([
    () => ({ calls: [open] }),
    () => ({
      calls: [
        call("page_run", {
          steps: [
            { waitFor: ["In stock", "Sold out"] },
            { click: "Submit order", ifShown: "Sold out" },
            { check: "In stock", checked: true, ifShown: "In stock" },
            { select: "Sort", values: ["Newest"] },
          ],
        }),
      ],
    }),
    ({ results }) => {
      assert.match(results.at(-1)!, /Skipped step 2/);
      return { calls: [report("Filtered")] };
    },
  ]);
  await agent({ model, browser: site.capability }).run().result;
  assert.deepEqual(
    site
      .acts()
      .map((c) => c.input.action)
      .filter((a) => (a as { type: string }).type !== "navigate"),
    [
      { type: "check", target: "k1:e10", checked: true },
      { type: "select", target: "k1:e11", values: ["Newest"] },
    ],
  );
  assert.deepEqual(site.submissions, []);
});

test("the default offers programs, groups form edits and branches on their result", async () => {
  const site = shop();
  const { model } = scripted([
    ({ tools }) => {
      assert.deepEqual(tools, ["page_run", "report"]);
      return {
        calls: [
          call("page_run", {
            steps: [
              { op: "fill", target: "k1:e2", text: "A" },
              { op: "fill", target: "Reference", text: "Tea" },
              { op: "click", target: "Blue kettle", ifShown: "Tea" },
            ],
          }),
        ],
      };
    },
    ({ results }) => {
      assert.match(results.at(-1)!, /24 EUR/);
      return { calls: [report("24 EUR", ["k1:e2"])] };
    },
  ]);
  const result = await agent({
    model,
    toolMode: undefined,
    browser: site.capability,
    start: { url: "https://shop.test/" },
  }).run().result;
  assert.equal(result.status, "done", result.error);
  assert.equal(site.calls.filter((c) => c.name === "browser_batch").length, 1);
  assert.equal(site.acts().length, 1);
});

for (const truncate of [false, true])
  test(
    "default program checks a streamed prefix without early dispatch, truncated=" + truncate,
    async () => {
      const site = shop();
      const judge = checks({ keeps: 0 });
      const steps = [
        { op: "fill", target: "k1:e2", text: "Tea" },
        { op: "click", target: "k1:e3" },
      ];
      const raw = JSON.stringify({ steps });
      const boundary = raw.indexOf("},{") + 1;
      const seen: number[][] = [];
      const sample = () => seen.push([judge.asked.commit.length, site.acts().length]);
      const { model } = scripted([
        () => ({
          calls: [call("page_run", { steps })],
          chunks: [
            [raw.slice(0, boundary), sample],
            [raw.slice(boundary), sample],
          ],
          streaming(m) {
            sample();
            if (truncate) m.stopReason = "length";
          },
        }),
        () => ({ calls: [report("Stopped", [], "blocked")] }),
      ]);
      await agent({
        model,
        toolMode: undefined,
        browser: site.capability,
        start: { url: "https://shop.test/" },
        access: "owner",
        approveStep: async () => assert.fail(),
        checks: judge.checks,
      }).run().result;
      assert.deepEqual(seen, [
        [1, 0],
        [1, 0],
        [1, 0],
      ]);
      assert.equal(judge.asked.commit.length, truncate ? 1 : 2);
      assert.deepEqual(site.submissions, truncate ? [] : ["Tea"]);
    },
  );

test("realtime decisions can use refs alone on a shared socket or include visual context", async () => {
  const { model, prompts } = scripted([]);
  const transports: string[] = [];
  const access = {
    ...model,
    sessionId: "shared",
    transport: "websocket" as const,
    streamFn: ((entry, context, options) => {
      assert.equal(options?.sessionId, "shared");
      transports.push(options?.transport ?? "");
      return model.streamFn(entry, context, options);
    }) satisfies StreamFn,
  };
  for (const jpeg of [undefined, "test-frame"]) {
    const decision = realtimeDecision(
      access,
      "Click Maple",
      'button "Maple" [ref=k1:e2]',
      jpeg,
      new AbortController().signal,
    );
    await decision.next();
  }
  assert.deepEqual(transports, ["websocket", "websocket"]);
  assert.match(prompts[0]!, /k1:e2/);
  assert.doesNotMatch(prompts[0]!, /image/);
  assert.match(prompts[1]!, /test-frame/);
});

for (const stale of [false, true])
  test(
    "structured programs return the page with " + (stale ? "a stale target" : "an empty search"),
    async () => {
      const site = shop();
      let actions = 0;
      const browser: BrowserCapability = {
        ...site.capability,
        async execute(name, input, signal) {
          if (name === "browser_act") {
            actions++;
            return { status: "failed", failureCode: "stale_target", message: "Target is stale." };
          }
          const result = await site.capability.execute(name, input, signal);
          if (
            name === "browser_observe" &&
            input &&
            typeof input === "object" &&
            "search" in input &&
            input.search &&
            result.observation
          )
            result.observation.text = 'No line matches "missing".';
          return result;
        },
      };
      const { model } = scripted([
        () => ({
          calls: [
            call("page_run", {
              steps: [stale ? { op: "click", target: "k1:e1" } : { op: "find", text: "missing" }],
            }),
          ],
        }),
        ({ results }) => {
          assert.match(results.at(-1)!, stale ? /Target is stale/ : /No line matches/);
          assert.match(results.at(-1)!, /Blue kettle/);
          return { calls: [report("Stopped", [], "blocked")] };
        },
      ]);
      const result = await agent({
        model,
        toolMode: "json",
        browser,
        start: { url: "https://shop.test/" },
      }).run().result;
      assert.equal(result.failure, undefined, result.error);
      assert.equal(actions, stale ? 1 : 0);
    },
  );

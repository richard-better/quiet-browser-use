/** Offline only. Treat saved model programs as text, never execute them. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ariaElements, SNAPSHOT_REF } from "@quietlabs/browser-contract";
import type { BrowserAgentEvent } from "@quietlabs/browser-actions/agent";
import { readSelection, selectedTasks, type TaskRecord } from "./online-mind2web/dataset";
import type { RunRecord } from "./record";

const normalize = (s: string) => s.toLowerCase().replace(/\s+/gu, " ").trim();
const click = /^(?:return\s+)?await\s+page\.click\(\s*(['"])([^'"]+)\1\s*\)\s*;?$/u;
const origin = (url?: string) => (url && URL.canParse(url) ? new URL(url).origin : undefined);

type Tool = Extract<BrowserAgentEvent, { type: "tool" }>;
type Span = { type: "span"; operation?: string; status: string; ms: number };
type Trace = BrowserAgentEvent | Span;

const failureReasons: [RegExp, string][] = [
  [/uncertain action requires/u, "inspection required"],
  [/dispatched but completion/u, "uncertain dispatch"],
  [/Screenshot is stale|Execution context was destroyed/u, "lost visual context"],
  [/outside the page|element is covered/u, "hidden or covered"],
  [/not editable/u, "not editable"],
  [/No element matches/u, "missing label"],
  [/elements match/u, "ambiguous label"],
  [/Inspect the new origin/u, "program boundary"],
  [/cycle of identical/u, "cycle"],
  [/Owner control/u, "handoff"],
  [/stale or|Target changed|no longer on the page/u, "stale target"],
];
function failureReason(event: Tool) {
  const first = event.output.split("\n", 1)[0]!;
  return failureReasons.find(([pattern]) => pattern.test(first))?.[1] ?? "other";
}
const codeOf = (event: Tool) => (event.input as { code?: string }).code?.trim() ?? "";
const lookup = (code: string) =>
  /^(?:return\s+)?await\s+page\.(?:find|extract|read)\(/u.test(code) &&
  code.split("page.").length === 2;

function lookupReason(code: string, prior?: Tool) {
  if (!prior) return "initial";
  if (prior.tool === "report") return "report feedback";
  if (!prior.ok)
    return failureReason(prior) === "inspection required"
      ? "inspection recovery"
      : "other recovery";
  if (prior.output.startsWith("No line matches "))
    return code.includes("page.read(") ? "read after miss" : "refine miss";
  if (/page\.read\(\s*[1-9]/u.test(code)) return "pagination";
  const last = [...codeOf(prior).matchAll(/page\.(\w+)\(/gu)].at(-1)?.[1];
  return last && ["find", "extract", "read"].includes(last) ? "follow-up lookup" : "after action";
}

type Breakdown = {
  groups: Record<string, { count: number; modelMs: number; toolMs: number; characters: number }>;
  firstPartScroll: { count: number; ms: number; followedByRefusal: number };
};
const emptyBreakdown = (): Breakdown => ({
  groups: {},
  firstPartScroll: { count: 0, ms: 0, followedByRefusal: 0 },
});
/** Classify by the immediately preceding tool, not by whether the answer eventually passed. */
export function breakdown(events: Trace[], result = emptyBreakdown()) {
  let prior: Tool | undefined;
  let ms = 0;
  let lastBrowser: Span | undefined;
  let wrapper = false;
  for (const event of events) {
    if (event.type === "span") {
      if (event.operation === "browser_act" || event.operation === "browser_observe")
        lastBrowser = event;
      continue;
    }
    if (event.type === "model") {
      ms += event.ms;
      continue;
    }
    if (event.type !== "tool") continue;
    const code = codeOf(event);
    if (event.tool === "page_run" && (!event.ok || lookup(code))) {
      const reason = event.ok
        ? "lookup / " + lookupReason(code, prior)
        : "failure / " + failureReason(event);
      const group = (result.groups[reason] ??= { count: 0, modelMs: 0, toolMs: 0, characters: 0 });
      group.count++;
      group.modelMs += ms;
      group.toolMs += event.ms;
      group.characters += event.output.length;
    }
    if (wrapper && !event.ok && failureReason(event) === "inspection required") {
      result.firstPartScroll.followedByRefusal++;
    }
    wrapper = false;
    // Historical tool spans omit action arguments. Infer the reveal only from a trailing
    // browser_act after a read, never from a click before that read.
    if (
      event.ok &&
      /page\.read\(0\)\s*;?$/u.test(code) &&
      lastBrowser?.operation === "browser_act"
    ) {
      const first = event.output.split("\n").find((line) => line.includes("[ref="));
      if (
        first &&
        /^\s*- generic (?:\[active\] )?\[ref=[^\]]+\](?: \[modal\])?:?\s*$/u.test(first)
      ) {
        const scroll = result.firstPartScroll;
        scroll.count++;
        scroll.ms += lastBrowser.ms;
        wrapper = lastBrowser.status === "error";
      }
    }
    prior = event;
    lastBrowser = undefined;
    ms = 0;
  }
  return result;
}

export function auditTurns(task: Pick<TaskRecord, "website" | "confirmed_task">, events: Trace[]) {
  const counts = {
    modelCalls: 0,
    modelMs: 0,
    failedPrograms: 0,
    failedProgramModelMs: 0,
    lookups: 0,
    lookupModelMs: 0,
    programs: 0,
    paths: 0,
    singleClicks: 0,
    thenFind: 0,
    thenRead: 0,
    thenClick: 0,
    unique: 0,
    literal: 0,
    literalModelMs: 0,
  };
  let previous: { text: string } | undefined;
  let current = origin(task.website);
  let elapsed = 0;
  for (const event of events) {
    if (event.type === "model") {
      counts.modelCalls++;
      counts.modelMs += event.ms;
      elapsed += event.ms;
      continue;
    }
    if (event.type !== "tool") continue;
    const before = current;
    current = origin(event.url);
    const prior = previous;
    previous = undefined;
    const ms = elapsed;
    elapsed = 0;
    if (event.tool !== "page_run") continue;
    counts.programs++;
    const code = codeOf(event);
    if (/\bpage\.path\s*\(/u.test(code)) counts.paths++;
    if (!event.ok) {
      counts.failedPrograms++;
      counts.failedProgramModelMs += ms;
      continue;
    }
    if (lookup(code)) {
      counts.lookups++;
      counts.lookupModelMs += ms;
    }
    const ref = click.exec(code)?.[2];
    if (prior && ms > 0) {
      if (/^(?:return\s+)?await\s+page\.(find|extract)\(/u.test(code)) counts.thenFind++;
      if (/^(?:return\s+)?await\s+page\.read\(/u.test(code)) counts.thenRead++;
      if (ref && SNAPSHOT_REF.test(ref)) {
        counts.thenClick++;
        const items = ariaElements(prior.text);
        const label = normalize(items.find((e) => e.ref === ref)?.name ?? "");
        if (
          label &&
          new Set(items.filter((e) => normalize(e.name) === label).map((e) => e.ref)).size === 1
        ) {
          counts.unique++;
          // Proxy for predictability, not proof the label was knowable or the full snapshot unique.
          const words = (s: string) =>
            " " +
            normalize(s)
              .replace(/[^\p{L}\p{N}]+/gu, " ")
              .trim() +
            " ";
          if (
            label.length >= 3 &&
            words(label).trim() &&
            words(task.confirmed_task).includes(words(label))
          ) {
            counts.literal++;
            counts.literalModelMs += ms;
          }
        }
      }
    }
    if (ref && SNAPSHOT_REF.test(ref)) {
      counts.singleClicks++;
      if (before && current === before) previous = { text: event.output };
    }
  }
  return counts;
}

async function auditBatch(batch: string) {
  const selection = await readSelection();
  const tasks = new Map((await selectedTasks(selection)).map((t) => [t.task_id, t]));
  const reasons = new Map<string, Breakdown>();
  const totals = new Map<string, ReturnType<typeof auditTurns>>();
  const pairs = new Map<string, Map<string, RunRecord>>();
  for (const dir of (await readdir(join(batch, "runs"))).sort()) {
    const base = join(batch, "runs", dir);
    const file = Bun.file(join(base, "run.json"));
    if (!(await file.exists())) continue;
    const run: RunRecord = await file.json();
    if (!["quiet-agent-js", "quiet-agent-lean", "quiet-agent-path"].includes(run.arm)) continue;
    const task = tasks.get(run.scenario);
    if (!task) throw new Error("Expected a batch from the committed selection");
    const events = (await readFile(join(base, "quiet-trace.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    reasons.set(run.arm, breakdown(events, reasons.get(run.arm)));
    const counts = auditTurns(task, events);
    const total = totals.get(run.arm) ?? auditTurns(task, []);
    for (const k of Object.keys(counts) as (keyof typeof counts)[]) total[k] += counts[k];
    totals.set(run.arm, total);
    const key = run.scenario + "#" + run.repetition;
    const arms = pairs.get(key) ?? new Map<string, RunRecord>();
    if (arms.has(run.arm)) throw new Error("Duplicate arm in task repetition");
    arms.set(run.arm, run);
    pairs.set(key, arms);
  }
  const matched = [];
  for (const arms of pairs.values()) {
    const js = arms.get("quiet-agent-js"),
      lean = arms.get("quiet-agent-lean");
    if (!js || !lean || js.model.unmeteredCalls || lean.model.unmeteredCalls) continue;
    matched.push({
      site: new URL(tasks.get(js.scenario)!.website).hostname,
      rep: js.repetition,
      js: js.grade.outcome,
      lean: lean.grade.outcome,
      jsMs: js.milliseconds,
      jsUsd: js.model.usd,
      deltaMs: lean.milliseconds - js.milliseconds,
      deltaCalls: lean.model.calls - js.model.calls,
      deltaUsd: lean.model.usd - js.model.usd,
    });
  }
  return { turns: Object.fromEntries(totals), reasons: Object.fromEntries(reasons), matched };
}

if (import.meta.main) {
  const batch = process.argv[2];
  if (!batch) throw new Error("Supply a local Online-Mind2Web batch directory");
  console.log(JSON.stringify(await auditBatch(batch), null, 2));
}

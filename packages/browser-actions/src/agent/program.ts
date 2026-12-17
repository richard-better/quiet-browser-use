import { ariaElements, SNAPSHOT_REF, browserWaitFields } from "@quietlabs/browser-contract";
import { z } from "zod";
import { browserAction } from "../actions";
import type { PageSession } from "./page-session";
import { extractFields, queries } from "./page-run";
import { workflowMethods, workflowPlan, tableRows } from "./workflow";
import type { Outcome } from "./tools";

export type ToolMode = "mixed" | "json" | "javascript" | "workflow" | "path";
const target = {
  target: z.string().min(1),
  role: z.string().optional(),
  optional: z.boolean().optional(),
};
const condition = { ifShown: z.string().min(1).optional() };
const step = z.discriminatedUnion("op", [
  z.strictObject({
    ...condition,
    op: z.literal("click"),
    ...target,
    holdMs: z.number().int().min(1).max(15_000).optional(),
  }),
  z.strictObject({ ...condition, op: z.literal("hover"), ...target }),
  z.strictObject({ ...condition, op: z.literal("drag"), ...target, to: z.string().min(1) }),
  z.strictObject({
    ...condition,
    op: z.literal("fill"),
    ...target,
    text: z.string(),
    submit: z.boolean().optional(),
  }),
  z.strictObject({
    ...condition,
    op: z.literal("select"),
    ...target,
    values: z.array(z.string()).min(1),
  }),
  z.strictObject({ ...condition, op: z.literal("check"), ...target, checked: z.boolean() }),
  z.strictObject({ ...condition, op: z.literal("press"), key: z.string().min(1) }),
  z.strictObject({
    ...condition,
    op: z.literal("read"),
    part: z.number().optional(),
    full: z.boolean().optional(),
  }),
  z.strictObject({ ...condition, op: z.literal("find"), text: z.union([z.string(), queries]) }),
  z.strictObject({ ...condition, op: z.literal("extract"), text: queries }),
  z.strictObject({ ...condition, op: z.literal("navigate"), url: z.url() }),
  z.strictObject({ ...condition, op: z.literal("back") }),
  z.strictObject({
    ...condition,
    op: z.literal("scroll"),
    direction: z.enum(["up", "down"]),
    pixels: z.number().optional(),
    ref: z.string().optional(),
    screenshot: z.boolean().optional(),
  }),
  z.strictObject({
    ...condition,
    op: z.literal("wait"),
    ...browserWaitFields,
    ref: z.string().optional(),
    seconds: z.number().optional(),
  }),
  z.strictObject({ ...condition, op: z.literal("screenshot"), labels: z.boolean().optional() }),
  z.strictObject({
    ...condition,
    op: z.literal("click_at"),
    x: z.number(),
    y: z.number(),
    holdMs: z.number().int().min(1).max(15_000).optional(),
  }),
  z.strictObject({ ...condition, op: z.literal("switch_tab"), index: z.number().int() }),
  z.strictObject({
    ...condition,
    op: z.literal("dialog"),
    accept: z.boolean(),
    text: z.string().optional(),
  }),
  z.strictObject({ ...condition, op: z.literal("upload"), ref: z.string(), artifact: z.string() }),
  z.strictObject({ ...condition, op: z.literal("handoff"), reason: z.string().min(1) }),
]);
type Step = z.infer<typeof step>;
const stepsSchema = z.array(step).min(1).max(12);
export const jsonProgram = z.object({ steps: stepsSchema, batch: z.boolean().optional() });
export const jsProgram = z.object({ code: z.string().min(1).max(16000) });

const pathInput = z
  .tuple([z.string().regex(SNAPSHOT_REF), z.string().trim().min(1)])
  .rest(z.string().trim().min(1));
const normalizeLabel = (label: string) => label.toLowerCase().replace(/\s+/gu, " ").trim();

const facade = (mode: ToolMode) => `
 ${mode === "workflow" ? 'const workflow=async input=>parse(await call("workflow",stringify(input)));' : ""}
 const send = async step => parse(await call("step", stringify(step)));
 const page = Object.freeze({
   ${mode === "workflow" ? workflowMethods : ""}
   ${mode === "path" ? 'path:async (...targets)=>parse(await call("path",stringify(targets))),' : ""}
   click:(target,role)=>send({op:"click",target,role}),
   hold:(target,holdMs,role)=>send({op:"click",target,holdMs,role}),
   hover:(target,role)=>send({op:"hover",target,role}),
   drag:(target,to,role)=>send({op:"drag",target,to,role}),
   fill:(target,text,submit)=>send({op:"fill",target,text,submit}),
   press:key=>send({op:"press",key}),
   check:(target,checked)=>send({op:"check",target,checked}),
   select:(target,values)=>send({op:"select",target,values:Array.isArray(values)?values:[values]}),
   read:(part,full)=>send({op:"read",part,full}),
   find:text=>send({op:"find",text}),
   extract:text=>send({op:"extract",text}),
   navigate:url=>send({op:"navigate",url}),
   back:()=>send({op:"back"}),
   wait:options=>send({op:"wait",...(typeof options==="string"||Array.isArray(options)?{text:options}:options)}),
   scroll:(direction="down",pixels,ref)=>send({op:"scroll",direction,pixels,ref}),
   screenshot:labels=>send({op:"screenshot",labels}),
   clickAt:(x,y,holdMs)=>send({op:"click_at",x,y,holdMs}),
   switchTab:index=>send({op:"switch_tab",index}),
   dialog:(accept,text)=>send({op:"dialog",accept,text}),
   upload:(ref,artifact)=>send({op:"upload",ref,artifact}),
   handoff:reason=>send({op:"handoff",reason}),
   batch:async steps=>parse(await call("batch", stringify(steps)))
 });
`;

function action(s: Step) {
  if (s.op === "press") return { type: "press", key: s.key };
  if (!("target" in s) || !s.target || s.op === "wait") return undefined;
  const { op, target, ifShown: _, ...args } = s;
  return {
    type: op === "fill" ? "type" : op,
    ...args,
    ...(SNAPSHOT_REF.test(target) ? { ref: target } : { name: target }),
  };
}

/** Speculate only on a complete unconditional first action. */
export function firstProgramAction(raw: unknown) {
  const parsed = step.safeParse(raw);
  if (parsed.success && !parsed.data.ifShown) return action(parsed.data);
}

function formLength(steps: Step[], start: number) {
  let end = start;
  for (; end < steps.length; end++) {
    const next = steps[end]!;
    if (next.ifShown || ("optional" in next && next.optional)) break;
    if (next.op === "click") {
      if (!next.holdMs && end > start) end++;
      break;
    }
    if (next.op === "fill" && next.submit) break;
    if (!["fill", "select", "check"].includes(next.op)) break;
  }
  return Math.max(1, end - start);
}

// Only defer calls whose result cannot be inspected. QuickJS still parses and executes
// the original source. Any expression, branch, read or return uses the ordinary step path.
function literalFormLength(code: string) {
  const lines = code.trim().replace(/;$/u, "").split(";");
  if (lines.length < 2 || lines.length > 12) return 0;
  const literal = /^(?:"[^"\\\r\n]*"|'[^'\\\r\n]*'|true|false)$/u;
  for (const [index, line] of lines.entries()) {
    const call = /^await\s+page\.(fill|check|select|click)\((.*)\)$/u.exec(line.trim());
    if (!call) return 0;
    const args = call[2]!.split(",");
    if (call[1] === "click" && index !== lines.length - 1) return 0;
    if (
      args.length !== (call[1] === "click" ? 1 : 2) ||
      !args.every((arg) => literal.test(arg.trim()))
    )
      return 0;
  }
  return lines.length;
}

type Invoke = (tool: string, input: object, id: string) => Promise<Outcome>;

/** The VM can only request a validated step. Neither report nor nested programs are callable. */
export async function executeProgram(
  page: PageSession,
  id: string,
  signal: AbortSignal,
  invoke: Invoke,
  input: (z.infer<typeof jsonProgram> | z.infer<typeof jsProgram>) & {
    finish?: { whenShown: string };
  },
  mode: ToolMode,
  batchForms = false,
): Promise<Outcome> {
  let count = 0;
  let last: Outcome | undefined;
  let boundary = false;
  const run = async (steps: Step[]) => {
    signal.throwIfAborted();
    if (boundary)
      throw new Error("Inspect the new origin, tab, screenshot or dialog before continuing.");
    if (!steps.length || count + steps.length > 12)
      throw new Error("At most 12 operations per program.");
    if (last) last.canFinish = false;
    const before = page.latestSnapshot();
    const alreadyShown = input.finish && page.shows(input.finish.whenShown);
    const s = steps[0]!;
    count += steps.length;
    if (steps.length === 1 && s.ifShown && !page.shows(s.ifShown))
      return "Skipped: condition absent.";
    const actions = steps.map(action);
    const { op, ifShown: _, ...args } = s;
    const act = actions.every(Boolean);
    if (steps.length > 1 && (!act || steps.some((entry) => entry.ifShown)))
      throw new Error("Batch only unconditional form actions.");
    // An intermediate snapshot was visible to the program alone. The model cannot use a diff against it.
    if (last) page.resetView();
    last = await invoke(
      act ? "page_act" : op === "extract" ? "page_find" : "page_" + op,
      act ? { actions } : args,
      id + ":" + count,
    );
    if (!last.ok) throw new Error("Step failed.");
    if (count === 1 && (s.op === "find" || s.op === "read")) last.observation = s.op;
    if (s.op === "click_at") last.observation = { x: s.x, y: s.y };
    const after = page.latestSnapshot();
    boundary =
      !!last.image ||
      !!after?.dialog ||
      op === "handoff" ||
      op === "switch_tab" ||
      (!!before &&
        !!after &&
        (new URL(before.url).origin !== new URL(after.url).origin ||
          before.tabs.find((t) => t.active)?.index !== after.tabs.find((t) => t.active)?.index));
    if (
      boundary ||
      steps.at(-1)?.op !== "click" ||
      (alreadyShown && before?.url === after?.url) ||
      steps.some((step) => "optional" in step && step.optional)
    )
      last.canFinish = false;
    // A terminal search discards the preceding step's page, leaving nothing to act on if it misses.
    if (
      !boundary &&
      op === "find" &&
      "steps" in input &&
      count === input.steps.length &&
      last.text.startsWith("No line matches ")
    ) {
      page.resetView();
      const read = await invoke("page_read", {}, id + ":fallback");
      last = {
        ...read,
        text: last.text + "\n\n" + read.text,
        observation: "read",
        canFinish: false,
      };
    }
    if (op === "read") last.explicitRead = true;
    if (op === "extract") last.text = extractFields(s.text, last.text);
    return last.text;
  };
  // Resolve each label only against the state returned by the preceding click. Missing
  // or ambiguous labels stop the script with that observation still visible to the model.
  const follow = async (value: unknown) => {
    const [target, ...labels] = pathInput.parse(value);
    if (count + labels.length + 1 > 12) throw new Error("At most 12 operations per program.");
    let text = await run([{ op: "click", target }]);
    for (const label of labels) {
      if (boundary)
        throw new Error("Inspect the new origin, tab, screenshot or dialog before continuing.");
      const snapshot = page.latestSnapshot();
      const matches = new Set<string>();
      for (const view of [snapshot?.full, snapshot?.effect?.changed]) {
        if (!view) continue;
        for (const item of ariaElements(view)) {
          if (normalizeLabel(item.name) === normalizeLabel(label)) matches.add(item.ref);
        }
      }
      if (matches.size !== 1)
        throw new Error(
          `Stopped before ${JSON.stringify(label)}: ${matches.size} exact matches. Inspect the last result.`,
        );
      text = await run([{ op: "click", target: [...matches][0]! }]);
    }
    return text;
  };

  const runWorkflow = async (value: unknown) => {
    if (boundary)
      throw new Error("Inspect the new origin, tab, screenshot or dialog before continuing.");
    const plan = workflowPlan(value, page.latestSnapshot());
    if (plan.limit !== undefined) {
      await run([{ op: "read" }]);
      if (!last || boundary) return last?.text ?? "";
      last.text = tableRows(page.latestSnapshot()!.full, plan.limit);
      page.resetView();
      return last.text;
    }
    const steps = stepsSchema.parse(plan.steps);
    if (plan.batch) return run(steps);
    if (count + steps.length > 12) throw new Error("At most 12 operations per program.");
    let text = "";
    for (const s of steps) {
      if (plan.option && s === steps.at(-1) && s.op === "click" && !boundary) {
        const found = await page.named({ name: plan.option, exact: true }, false, signal);
        if ("error" in found) throw new Error(found.error);
        s.target = found.ref;
      }
      text = await run([s]);
    }
    return text;
  };
  try {
    if ("steps" in input) {
      if (input.batch) await run(input.steps);
      else {
        for (let i = 0; i < input.steps.length;) {
          const n =
            batchForms && input.batch !== false && !input.finish ? formLength(input.steps, i) : 1;
          await run(input.steps.slice(i, i + n));
          i += n;
        }
      }
    } else {
      const { ScriptRuntime } = await import("@quietlabs/browser-sandbox");
      const runtime = new ScriptRuntime(facade(mode), { cpuMs: 500, timeoutMs: 60000 });
      const formLength = batchForms && !input.finish ? literalFormLength(input.code) : 0;
      const fields: Step[] = [];
      const result = await runtime.run(
        id,
        input.code,
        async (method, value) => {
          if (method === "step") {
            const entry = step.parse(value);
            if (!formLength) return run([entry]);
            fields.push(entry);
            if (fields.length < formLength) return "";
            const parsed = browserAction.array().safeParse(fields.map(action));
            if (parsed.success && page.batchable(parsed.data.map((action) => ({ action }))))
              return run(fields);
            let text = "";
            for (const field of fields) text = await run([field]);
            return text;
          }
          if (method === "batch") return run(jsonProgram.shape.steps.parse(value));
          if (mode === "path" && method === "path") return follow(value);
          if (mode === "workflow" && method === "workflow") return runWorkflow(value);
          throw new Error("Unknown page operation.");
        },
        { signal },
      );
      signal.throwIfAborted();
      if (result.message) throw new Error(result.message);
      if (result.output !== null && !last?.image && !boundary) {
        const text =
          typeof result.output === "string" ? result.output : JSON.stringify(result.output);
        if (text !== last?.text) {
          // An intermediate snapshot was visible to the program alone. The model cannot use a diff against it.
          if (last) page.resetView();
          return {
            ok: true,
            text: "Program output (verify against observed evidence):\n" + text,
            url: page.latestSnapshot()?.url,
          };
        }
      }
    }
    return last ?? { ok: true, text: "No page operation ran." };
  } catch (error) {
    signal.throwIfAborted();
    if (last && !last.ok) return last;
    return {
      ...last,
      ok: false,
      text: `Program stopped at operation ${count}: ${error instanceof Error ? error.message : String(error)}\n${last?.text ?? ""}`,
    };
  }
}

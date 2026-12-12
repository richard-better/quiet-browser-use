import {
  ariaElements,
  parseAriaLine,
  resolveNamed,
  SNAPSHOT_REF,
} from "@quietlabs/browser-contract";
import { z } from "zod";
import type { Snapshot } from "../actions";

export const workflowMethods = `
   search:(text,target)=>workflow({op:"search",text,target}),
   choose:(target,value)=>workflow({op:"choose",target,value}),
   form:(fields,submit)=>workflow({op:"form",fields,submit}),
   filters:fields=>workflow({op:"filters",fields}),
   table:(limit=10)=>workflow({op:"table",limit}),
`;

const label = z.string().trim().min(1).max(300);
const request = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("search"), text: label, target: label.optional() }),
  z.strictObject({ op: z.literal("choose"), target: label, value: label }),
  z.strictObject({
    op: z.literal("form"),
    fields: z.record(label, z.string()),
    submit: label.optional(),
  }),
  z.strictObject({ op: z.literal("filters"), fields: z.record(label, z.boolean()) }),
  z.strictObject({ op: z.literal("table"), limit: z.number().int().min(1).max(40) }),
]);

/** Expand helpers into the same validated actions as handwritten programs. */
export function workflowPlan(raw: unknown, page: Snapshot | undefined) {
  const input = request.parse(raw);
  if (input.op === "table") return { limit: input.limit };
  if (input.op === "form" || input.op === "filters") {
    const fields = Object.entries(input.fields);
    if (!fields.length) throw new Error("Supply at least one field.");
    const steps: object[] = fields.map(([target, value]) =>
      typeof value === "boolean"
        ? { op: "check", target, checked: value }
        : { op: "fill", target, text: value },
    );
    if (input.op === "form" && input.submit) steps.push({ op: "click", target: input.submit });
    return { steps, batch: true };
  }
  if (!page) throw new Error("Open a page first.");
  const elements = ariaElements(page.full);
  if (input.op === "search") {
    let target = input.target;
    if (!target) {
      const fields = elements.filter(
        (e) =>
          (e.role === "searchbox" ||
            (["textbox", "combobox"].includes(e.role) && /\bsearch\b/iu.test(e.name))) &&
          !e.states.some((s) => ["offscreen", "aria-hidden", "disabled"].includes(s)),
      );
      if (fields.length !== 1)
        throw new Error("Name the search field with page.search(text,target).");
      target = fields[0]!.ref;
    }
    return { steps: [{ op: "fill", target, text: input.text, submit: true }], batch: false };
  }
  const found = SNAPSHOT_REF.test(input.target)
    ? { ref: input.target }
    : resolveNamed([page.full], { name: input.target, exact: true }, false);
  if ("error" in found) throw new Error(found.error);
  const control = elements.find((e) => e.ref === found.ref);
  if (!control) throw new Error("Read the control before choosing a value.");
  if (control.options.length && ["combobox", "listbox"].includes(control.role))
    return { steps: [{ op: "select", target: found.ref, values: [input.value] }], batch: false };
  if (!["button", "combobox", "listbox"].includes(control.role))
    throw new Error("Choose a menu button or a selection field.");
  const steps: object[] = [];
  if (!control.states.includes("expanded")) steps.push({ op: "click", target: found.ref });
  steps.push({ op: "click", target: input.value });
  return { steps, batch: false, option: input.value };
}

/** Keep row boundaries and cell refs intact. Never infer associations across columns. */
export function tableRows(text: string, limit: number) {
  const rows: string[][] = [];
  let indent = -1;
  for (const raw of text.split("\n")) {
    const line = parseAriaLine(raw);
    if (!line) continue;
    if (line.role === "row") {
      if (rows.length === limit) break;
      rows.push([raw.trim()]);
      indent = line.indent;
    } else if (line.indent <= indent) indent = -1;
    else if (
      indent >= 0 &&
      ["cell", "gridcell", "columnheader", "rowheader", "text"].includes(line.role)
    )
      rows.at(-1)!.push(raw.trim());
  }
  return rows.length
    ? rows.map((row) => row.join("\n  ")).join("\n")
    : "No table rows on this part. Use page.find or page.read.";
}

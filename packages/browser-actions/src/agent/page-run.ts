import { parseAriaLine, SNAPSHOT_REF } from "@quietlabs/browser-contract";
import { z } from "zod";
import type { BrowserAction } from "../actions";
import type { PageSession } from "./page-session";

const literal = z.string().trim().min(1).max(300);
const conditional = { ifShown: literal.optional() };
export const queries = z.array(literal).min(1).max(12);

// Only scrolling can loop. A write, including a checked click, is never replayed implicitly.
export const program = z.object({
  steps: z
    .array(
      z.union([
        z.strictObject({ click: literal, role: literal.optional(), ...conditional }),
        z.strictObject({ drag: literal, to: literal, role: literal.optional(), ...conditional }),
        z.strictObject({
          fill: literal,
          text: z.string(),
          submit: z.boolean().optional(),
          ...conditional,
        }),
        z.strictObject({
          check: literal,
          checked: z.boolean(),
          role: literal.optional(),
          ...conditional,
        }),
        z.strictObject({ select: literal, values: z.array(literal).min(1), ...conditional }),
        z.strictObject({
          waitFor: z.union([literal, z.array(literal).min(1).max(5)]),
          ...conditional,
        }),
        z.strictObject({ scrollUntil: literal, ...conditional }),
      ]),
    )
    .min(1)
    .max(12),
  extract: queries.optional(),
});

/** Group the observed lines by field without asking the model to parse every surrounding card.
 * Keep context when a label alone would lose the value, as in a row of adjacent cells. */
export function extractFields(terms: string[], text: string) {
  const blocks = text.split("\n---\n").filter((block) => /^\s*- /u.test(block));
  if (!blocks.length) return text;
  const rows = blocks.map((block) =>
    block.split("\n").flatMap((raw) => {
      const line = parseAriaLine(raw);
      if (!line) return [];
      const shown = [line.name, line.value].filter(Boolean).join(" ");
      const ref = line.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
      return shown ? [{ shown, ref }] : [];
    }),
  );
  const fields = terms.map((term) => {
    const key = term.toLowerCase();
    const matches = rows.flatMap((block, index) =>
      block.flatMap(({ shown, ref }) => {
        if (!shown.toLowerCase().includes(key)) return [];
        return [{ text: shown, ref, block: index }];
      }),
    );
    return { term, matches };
  });
  const context = new Set<number>();
  for (const { term, matches } of fields) {
    for (const match of matches) {
      if (
        matches.length > 1 ||
        !match.ref ||
        match.text.toLowerCase().replace(/:$/u, "") === term.toLowerCase()
      )
        context.add(match.block);
    }
  }
  const compact = JSON.stringify({
    fields,
    context: Object.fromEntries([...context].map((index) => [index, blocks[index]])),
  });
  return fields.some((field) => field.matches.length) && compact.length <= text.length + 500
    ? compact
    : text;
}

export async function runPage(
  page: PageSession,
  input: z.infer<typeof program>,
  id: string,
  signal: AbortSignal,
) {
  const start = page.latestSnapshot();
  if (!start || start.dialog) throw new Error("Read the page or handle its dialog first.");
  const origin = new URL(start.url).origin;
  if (origin === "null") throw new Error("Open a site before running a program.");
  let count = 0;
  const notes: string[] = [];
  const checkPage = () => {
    const snapshot = page.latestSnapshot()!;
    if (snapshot.dialog) throw new Error("Handle the dialog first.");
    if (
      new URL(snapshot.url).origin !== origin ||
      snapshot.tabs.find((t) => t.active)?.index !== start.tabs.find((t) => t.active)?.index
    )
      throw new Error("The origin or tab changed. Inspect the new page.");
  };
  const perform = async (action: BrowserAction) => {
    signal.throwIfAborted();
    checkPage();
    if (count >= 12) throw new Error("Reached the 12 action limit.");
    const result = await page.perform(`${id}:${count++}`, action, signal);
    const { snapshot } = result;
    if (!result.ok || result.ended || snapshot.dialog)
      throw new Error(
        result.ended ?? result.message ?? "Handle the current page before continuing.",
      );
    checkPage();
  };

  /** A current control's ref: given as a ref, or found now by its name and role. */
  const locate = async (target: string, role?: string) => {
    if (SNAPSHOT_REF.test(target)) return target;
    const found = await page.named({ name: target, role }, false, signal);
    if ("error" in found) throw new Error(found.error);
    return found.ref;
  };

  try {
    for (const [i, step] of input.steps.entries()) {
      if (step.ifShown && !page.shows(step.ifShown)) {
        notes.push(`Skipped step ${i + 1} (condition absent).`);
        continue;
      }
      if ("scrollUntil" in step) {
        const seen = new Set<string>();
        while (!page.shows(step.scrollUntil)) {
          const state = page.state();
          if (seen.has(state))
            throw new Error("Scrolling repeated a page without finding the text.");
          seen.add(state);
          await perform({ type: "scroll", direction: "down" });
        }
      } else if ("waitFor" in step) {
        const alternatives = typeof step.waitFor === "string" ? [step.waitFor] : step.waitFor;
        if (!alternatives.some((text) => page.shows(text)))
          await perform({ type: "wait", text: step.waitFor, timeoutMs: 5000 });
      } else if ("check" in step || "select" in step) {
        const target = "check" in step ? step.check : step.select;
        if (i !== 0 && SNAPSHOT_REF.test(target))
          throw new Error("After the first step, use a live name instead of a ref.");
        if ("check" in step)
          await perform({
            type: "check",
            ref: await locate(step.check, step.role),
            checked: step.checked,
          });
        else
          await perform({
            type: "select",
            ref: await locate(step.select, "combobox"),
            values: step.values,
          });
      } else if ("drag" in step) {
        if (i !== 0 && [step.drag, step.to].some((end) => SNAPSHOT_REF.test(end)))
          throw new Error("After the first step, use a live name instead of a ref.");
        const from = await locate(step.drag, step.role);
        await perform({ type: "drag", ref: from, to: await locate(step.to) });
      } else {
        const typing = "fill" in step;
        const target = typing ? step.fill : step.click;
        const byRef = SNAPSHOT_REF.test(target);
        if (byRef && i !== 0)
          throw new Error("After the first step, use a live name instead of a ref.");
        const found = byRef
          ? { ref: target }
          : await page.named(
              typing ? { name: step.fill } : { name: step.click, role: step.role },
              typing,
              signal,
            );
        if ("error" in found) throw new Error(found.error);
        await perform(
          typing
            ? { type: "type", ref: found.ref, text: step.text, submit: step.submit ?? false }
            : { type: "click", ref: found.ref },
        );
      }
    }
    const extracted = input.extract
      ? extractFields(input.extract, await page.find(input.extract, signal))
      : undefined;
    const snapshot = page.latestSnapshot()!;
    return {
      ok: true,
      url: snapshot.url,
      text: [
        ...notes,
        extracted
          ? `Results from ${snapshot.url}:\n${extracted}`
          : page.render({ ok: true, snapshot }),
      ].join("\n"),
    };
  } catch (error) {
    signal.throwIfAborted();
    const snapshot = page.latestSnapshot()!;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      url: snapshot.url,
      text: page.render({
        ok: false,
        snapshot,
        message: `Stopped after ${count} attempted actions: ${reason}`,
      }),
    };
  }
}

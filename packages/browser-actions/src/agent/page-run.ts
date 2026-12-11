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
        z.strictObject({
          fill: literal,
          text: z.string(),
          submit: z.boolean().optional(),
          ...conditional,
        }),
        z.strictObject({ waitFor: literal, ...conditional }),
        z.strictObject({ scrollUntil: literal, ...conditional }),
      ]),
    )
    .min(1)
    .max(12),
  extract: queries.optional(),
});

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
        if (!page.shows(step.waitFor))
          await perform({ type: "wait", text: step.waitFor, timeoutMs: 5000 });
      } else {
        const typing = "fill" in step;
        const found = await page.named(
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
    const extracted = input.extract ? await page.find(input.extract, signal) : undefined;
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

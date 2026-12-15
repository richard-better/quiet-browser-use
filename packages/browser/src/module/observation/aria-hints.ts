/**
 * Tells apart controls the snapshot names alike, the idea agent-browser's snapshot hints carry.
 *
 * An icon-only button has no accessible name, so a toolbar of them reads as a column of
 * `button [ref=e5]` lines, and a product grid's "Add to cart" buttons read the same five times:
 * the model can only guess which ref is which. Each control whose name is empty or shared with
 * another control of its role gets a `[hint="..."]` attribute after its ref, built from what the
 * page draws or keeps on it: its icon's class (`icon:trash-2`), its image's file name
 * (`img:cart`), a hand-written test id, name or id (`id:save-draft`), and, when those do not tell
 * it apart, the text of the row, list item or card around it (`in:Blue mug $12`). A hint is an
 * attribute, never part of the name, so matching a ref or a named target against the page and
 * judging whether a step commits still read the element's real accessible name.
 *
 * Each piece is redacted whole, before any of it is cut to fit: a cut first could leave part of a
 * secret the redactor no longer recognises. A cut never falls inside a redacted span, and page text
 * too long to send whole is not used.
 */
import { ariaElements } from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { z } from "zod";
import { CONTROL_ROLES } from "./aria-compact";
import { evaluateIsolated } from "./isolated";

/** Hinted controls per page, so a page of hundreds of "Add" buttons costs a bounded number. */
const MAX_HINTS = 60;
/** A hint's characters, and the row text's within it. */
const HINT_CHARACTERS = 80;
const ROW_CHARACTERS = 40;
/** The longest piece of page text used; a longer one is left out rather than cut unredacted. */
const SAMPLE_CHARACTERS = 1_000;
/** What the task's redactor writes in place of a secret, which no cut may split. */
const REDACTED = "[redacted]";
/** A select's options share names across selects ("1" to "31") and are chosen by value. */
const UNHINTED = new Set(["option"]);
const REF = /\[ref=([^\]\s]+)\]/;

const partsSchema = z.object({
  icon: z.string(),
  img: z.string(),
  key: z.string(),
  row: z.string(),
});
const framesSchema = z.record(z.string(), partsSchema);
type Parts = z.infer<typeof partsSchema>;

const normal = (text: string) => text.toLowerCase().replace(/\s+/gu, " ").trim();

/** The snapshot with hints on unnamed and same-named controls; unchanged when none can be read. */
export async function annotateHints(
  page: Page,
  snapshot: string,
  redact: (value: string) => string,
): Promise<string> {
  const targets = hintTargets(snapshot);
  if (!targets.length) return snapshot;
  const refs = targets.map((target) => target.ref);
  const frames = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        return framesSchema.parse(
          await evaluateIsolated(frame, hintParts, { refs, characters: SAMPLE_CHARACTERS }),
        );
      } catch {
        return {};
      }
    }),
  );
  const parts = new Map(frames.flatMap((frame) => Object.entries(frame)));
  const hints = composeHints(
    targets.flatMap((target) => {
      const found = parts.get(target.ref);
      return found ? [{ ...target, parts: found }] : [];
    }),
    redact,
  );
  if (!hints.size) return snapshot;
  return snapshot
    .split("\n")
    .map((line) => {
      const ref = REF.exec(line)?.[1];
      const hint = ref === undefined ? undefined : hints.get(ref);
      if (hint === undefined) return line;
      // A line YAML quotes in single quotes writes a quote inside it twice.
      const attr = `[hint=${JSON.stringify(hint)}]`;
      const written = /^\s*- '/u.test(line) ? attr.replaceAll("'", "''") : attr;
      return line.replace(`[ref=${ref}]`, `[ref=${ref}] ${written}`);
    })
    .join("\n");
}

/**
 * The controls a hint would tell apart, in page order and at most {@link MAX_HINTS}: those with
 * no name, and those whose role and name another control shares anywhere on the page.
 */
export function hintTargets(snapshot: string) {
  const controls = ariaElements(snapshot).filter(
    (element) => CONTROL_ROLES.has(element.role) && !UNHINTED.has(element.role),
  );
  const key = (element: { role: string; name: string }) =>
    `${element.role} ${normal(element.name)}`;
  const counts = new Map<string, number>();
  for (const element of controls) counts.set(key(element), (counts.get(key(element)) ?? 0) + 1);
  return controls
    .filter((element) => normal(element.name) === "" || counts.get(key(element))! > 1)
    .slice(0, MAX_HINTS)
    .map(({ ref, role, name }) => ({ ref, role, name: normal(name) }));
}

/**
 * Each target's hint: what it carries of its own, and its row's text only where that is not
 * enough to tell it from another control of its role and name. Rows that begin alike show the
 * part of their text where they differ. A target with nothing to show gets no hint. Every piece is
 * redacted before it is windowed or clipped.
 */
export function composeHints(
  found: { ref: string; role: string; name: string; parts: Parts }[],
  redact: (value: string) => string,
) {
  const targets = found.map((target) => ({
    ...target,
    parts: {
      icon: redact(target.parts.icon),
      img: redact(target.parts.img),
      key: redact(target.parts.key),
      row: redact(target.parts.row),
    },
  }));
  const own = (parts: Parts) =>
    [parts.icon && `icon:${parts.icon}`, parts.img && `img:${parts.img}`, parts.key].filter(
      Boolean,
    );
  const groups = new Map<string, typeof targets>();
  for (const target of targets) {
    const group = `${target.role} ${target.name} ${own(target.parts).join(" ")}`;
    groups.set(group, [...(groups.get(group) ?? []), target]);
  }
  const hints = new Map<string, string>();
  for (const group of groups.values()) {
    // A row tells a target apart only when its own marks do not, and only if the rows differ;
    // a target alone with no marks of its own is known by its row.
    const rows = [...new Set(group.map((target) => target.parts.row))];
    const needsRow = group.length > 1 && rows.length > 1;
    const windows = needsRow ? rowWindows(rows) : new Map<string, string>();
    for (const target of group) {
      const pieces = own(target.parts);
      let row = "";
      if (needsRow) row = windows.get(target.parts.row) ?? "";
      else if (group.length === 1 && !pieces.length) row = window(target.parts.row, 0);
      if (row) pieces.push(`in:${row}`);
      if (pieces.length) hints.set(target.ref, clip(pieces.join(" "), HINT_CHARACTERS));
    }
  }
  return hints;
}

/**
 * A window of each row's text that the others' windows do not share: its start, or failing that
 * the stretch where it first differs from the row it is latest to part from.
 */
function rowWindows(rows: string[]) {
  const windows = new Map<string, string>();
  const starts = rows.map((row) => window(row, 0));
  rows.forEach((row, index) => {
    const start = starts[index]!;
    if (starts.filter((other) => other === start).length === 1) {
      windows.set(row, start);
      return;
    }
    let differs = 0;
    for (const other of rows)
      if (other !== row && window(other, 0) === start) {
        let at = 0;
        while (at < row.length && row[at] === other[at]) at++;
        differs = Math.max(differs, at);
      }
    windows.set(row, window(row, Math.max(0, differs - ROW_CHARACTERS / 2)));
  });
  return windows;
}

/** About {@link ROW_CHARACTERS} of `text` from `start`, beginning and ending on word boundaries. */
function window(text: string, start: number) {
  let from = start;
  if (from > 0 && /\S/u.test(text[from - 1]!)) {
    const space = text.indexOf(" ", from);
    if (space !== -1 && space - from < ROW_CHARACTERS / 2) from = space + 1;
  }
  let end = text.length;
  if (from + ROW_CHARACTERS < text.length) {
    const slice = text.slice(from, from + ROW_CHARACTERS + 1);
    end = from + Math.max(slice.lastIndexOf(" "), ROW_CHARACTERS / 2);
  }
  [from, end] = outsideRedacted(text, from, end);
  const cut = text.slice(from, end).trim();
  return `${from > 0 ? "…" : ""}${cut}${end < text.length ? "…" : ""}`;
}

function clip(text: string, characters: number) {
  if (text.length <= characters) return text;
  const [, end] = outsideRedacted(text, 0, characters - 1);
  return `${text.slice(0, end).trimEnd()}…`;
}

/**
 * The range `from` to `end` of `text` moved off any redacted span it would cut, so a span is kept
 * whole or left out whole.
 */
export function outsideRedacted(text: string, from: number, end: number): [number, number] {
  let at = text.indexOf(REDACTED);
  while (at !== -1 && at < end) {
    const after = at + REDACTED.length;
    if (at < from && from < after) from = after;
    if (end < after) end = at;
    at = text.indexOf(REDACTED, after);
  }
  return [from, Math.max(from, end)];
}

/** Runs in the page: what tells each of the given refs' elements apart, across open shadow roots. */
function hintParts(input: { refs: string[]; characters: number }) {
  const wanted = new Set(input.refs);
  const found: Record<string, { icon: string; img: string; key: string; row: string }> = {};
  // Text too long to send whole is not sent: cut here, before redaction, it could hold part of
  // a secret the redactor no longer recognises.
  const clean = (text: string | null | undefined) => {
    const whole = (text ?? "").replace(/\s+/g, " ").trim();
    return whole.length > input.characters ? "" : whole;
  };
  // Words a page or framework makes up, which say nothing of the element: React's `:r1:`,
  // Radix's `radix-:r2:`, a CSS-in-JS hash or a counter such as `mat-input-0`.
  const stable = (value: string | null) =>
    value !== null &&
    /^[a-z][\w-]{1,39}$/i.test(value) &&
    !/\d{2}/.test(value) &&
    !/(?:^|[-_])(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{4,}(?:$|[-_])/i.test(value) &&
    !/^(?:radix|headlessui|react-aria|mui|ember|rc|yui|ext|gwt|cdk|mat|ng|svelte|ui-id)[-_]/i.test(
      value,
    ) &&
    !/[-_]\d+$/.test(value);
  const ICON =
    /^(?:lucide|fa[srlbdt]?|bi|mdi|ri|ti|tabler|icon|glyphicon|octicon|ion|ionicon|la[srb]?|bx[sl]?|feather|heroicon|codicon|ph|uil)-(.+)$/;
  const MODIFIER =
    /^(?:solid|regular|light|thin|duotone|brands|sharp|fw|lg|sm|xs|xl|\d+x|spin|pulse|border|inverse|li|ul|outline|outlined|filled|fill|icon|stack(?:-\dx)?|(?:flip|rotate|pull|size)-.*)$/;
  const iconOf = (element: Element) => {
    const marks = [element, ...element.querySelectorAll("svg, i, span[class], use")].slice(0, 20);
    for (const mark of marks) {
      if (mark.localName === "use") {
        const href = mark.getAttribute("href") ?? mark.getAttribute("xlink:href") ?? "";
        const name = href.split("#").pop() ?? "";
        if (stable(name)) return name.replace(/^icon[-_]/i, "");
        continue;
      }
      const data = mark.getAttribute("data-icon") ?? mark.getAttribute("data-lucide");
      if (stable(data)) return data!;
      for (const name of mark.classList) {
        if (/^material-(?:icons|symbols)/.test(name)) {
          const ligature = clean(mark.textContent);
          if (/^[a-z][a-z0-9_]{1,30}$/.test(ligature)) return ligature;
        }
        const match = ICON.exec(name);
        if (match && !MODIFIER.test(match[1]!)) return match[1]!;
      }
    }
    return "";
  };
  const imageOf = (element: Element) => {
    const image =
      element instanceof HTMLImageElement
        ? element
        : element.querySelector('img[src]:not([src^="data:"])');
    const source = image?.getAttribute("src");
    if (!source || source.startsWith("data:")) return "";
    const file = (source.split(/[?#]/)[0]!.split("/").pop() ?? "").replace(/\.\w+$/, "");
    return stable(file) ? file : "";
  };
  const keyOf = (element: Element) => {
    for (const [attribute, label] of [
      ["data-testid", "testid"],
      ["name", "name"],
      ["id", "id"],
    ] as const) {
      const value = element.getAttribute(attribute);
      if (stable(value)) return `${label}:${value}`;
    }
    return "";
  };
  const rowOf = (element: Element) => {
    const row = element.parentElement?.closest(
      'tr, li, article, [role=row], [role=listitem], [role=article], [class*="card"]',
    );
    if (!row) return "";
    const own = (element as HTMLElement).innerText ?? "";
    const text = (row as HTMLElement).innerText ?? row.textContent ?? "";
    return clean(own ? text.replace(own, " ") : text);
  };
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
      const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
      if (ref === undefined || !wanted.has(ref)) continue;
      found[ref] = {
        icon: clean(iconOf(element)),
        img: clean(imageOf(element)),
        key: clean(keyOf(element)),
        row: rowOf(element),
      };
    }
  }
  return found;
}

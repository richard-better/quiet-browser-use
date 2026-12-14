/**
 * The page text a model reads by default: the aria snapshot without what says nothing, and
 * nothing a task could need left out.
 *
 * A snapshot nests every element it keeps, so a layout of tables and divs reads as lines of bare
 * `generic`, `cell` and `rowgroup` wrappers: on Hacker News a third of the lines carried no name,
 * value or text of their own, and indentation was a third of the characters. Here a wrapper that
 * holds one element gives way to it and an empty one goes, so the lines that remain are the
 * page's names, values, text and controls under the elements that group them, as a card groups
 * its title, price and button. Every ref still resolves, whether its line shows or not; `full`
 * reads the snapshot as the page gives it.
 */
import { parseAriaLine, type AriaLine } from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";

/** Roles that only group what they hold, which give way to the one element they hold. */
const WRAPPERS = new Set([
  "generic",
  "group",
  "none",
  "presentation",
  "listitem",
  "cell",
  "gridcell",
]);
/**
 * Roles that only carry text, whose line goes when the elements around it already say that text:
 * a calendar day's number under its button "Saturday, January 9, 2027", or a flight card's times
 * and price under the button named with all of them.
 */
const TEXT_ROLES = new Set(["generic", "text", "none", "presentation", "paragraph", "img"]);
/**
 * How far around a line its repeated text is looked for, so a page of many thousand siblings or
 * a deep nesting costs time in proportion to its lines.
 */
const NEAR_SIBLINGS = 8;
const SAYING_ANCESTORS = 6;
/** Attributes that leave a text line's meaning to its text. */
const PLAIN_ATTRS = /^(?:ref=|aria-hidden$|offscreen$|cursor=pointer$)/u;
/** Roles that say nothing when they hold nothing. A table's empty cell keeps its column. */
const EMPTY = new Set([
  "generic",
  "group",
  "none",
  "presentation",
  "listitem",
  "list",
  "row",
  "rowgroup",
  "table",
  "paragraph",
]);
/** Roles that are controls: a pointer cursor says nothing more of them. */
export const CONTROL_ROLES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

/** `addressed`: the line lost its address, which made it end in a colon. */
type Node = { line: string; indent: number; parsed?: AriaLine; children: Node[]; addressed?: true };

const ADDRESS = /^\s*- \/url: /u;

/**
 * The snapshot's lines as a tree, without the addresses of named elements: a link's name says
 * where it goes, and the addresses were a fifth of a page's tokens on Online-Mind2Web (batches of
 * 2026-12-09 and 10), where 2 of the agent's 10 navigations in about 1,000 calls went to an
 * address a page showed. A nameless link keeps its address, which is all that tells it apart; a
 * full read shows every address.
 */
function tree(lines: string[]) {
  const root: Node = { line: "", indent: -1, children: [] };
  const open: Node[] = [root];
  for (const line of lines) {
    const indent = line.search(/\S/);
    const node: Node = { line, indent, parsed: parseAriaLine(line), children: [] };
    while (open.length > 1 && open.at(-1)!.indent >= indent) open.pop();
    const parent = open.at(-1)!;
    if (parent.parsed?.name !== undefined && ADDRESS.test(line)) {
      parent.addressed = true;
      continue;
    }
    parent.children.push(node);
    open.push(node);
  }
  return root.children;
}

const refOf = (line: AriaLine) => line.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);

/**
 * Whether a line carries nothing but its ref: no name, value, state or annotation, and no
 * property of its own such as a link's `/url:`.
 */
function bare(node: Node, keep: ReadonlySet<string>) {
  const { parsed } = node;
  if (!parsed || parsed.name !== undefined || parsed.value !== undefined) return false;
  if (!parsed.attrs.every((attr) => attr.startsWith("ref="))) return false;
  const ref = refOf(parsed);
  if (ref !== undefined && keep.has(ref)) return false;
  return node.children.every((child) => child.parsed !== undefined);
}

const fold = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** The texts a line says of itself: its name and its value. */
const textsOf = (line: AriaLine) =>
  [line.name, line.value].flatMap((text) => (text && fold(text) ? [fold(text)] : []));

/** Whether `text` appears in `said` as whole words, so "9" is said by "January 9" but not "19". */
function within(text: string, said: readonly string[]) {
  return said.some((whole) => {
    let at = whole.indexOf(text);
    while (at !== -1) {
      const before = whole[at - 1];
      const after = whole[at + text.length];
      const word = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
      if (!word(before) && !word(after)) return true;
      at = whole.indexOf(text, at + 1);
    }
    return false;
  });
}

/**
 * The lines that only repeat what the lines around them say: a text line whose every text the
 * elements holding it already say, with nothing under it but such lines. A line marked
 * `[aria-hidden]` is a copy drawn for the eye, so what its siblings say counts too, as for a
 * field's value repeated beside it; one with no letter or digit, a separator dot, says nothing.
 */
function repeats(nodes: Node[], keep: ReadonlySet<string>) {
  const found = new Set<Node>();
  /** The texts of the siblings near `nodes[at]`, which a copy drawn for the eye sits beside. */
  const near = (siblings: Node[], at: number) =>
    siblings
      .slice(Math.max(0, at - NEAR_SIBLINGS), at + NEAR_SIBLINGS + 1)
      .flatMap((sibling) =>
        sibling === siblings[at] || !sibling.parsed ? [] : textsOf(sibling.parsed),
      );
  const visit = (node: Node, said: readonly string[], siblings: Node[], at: number): boolean => {
    const { parsed } = node;
    const own = parsed ? textsOf(parsed) : [];
    // The nearest ancestors' texts, a bounded number, are what a line's text repeats.
    const inner = [...said, ...own].slice(-SAYING_ANCESTORS);
    let all = node.children.length > 0 || own.length > 0;
    node.children.forEach((child, index) => {
      if (!visit(child, inner, node.children, index)) all = false;
    });
    if (!parsed || !TEXT_ROLES.has(parsed.role) || !all) return false;
    if (!parsed.attrs.every((attr) => PLAIN_ATTRS.test(attr))) return false;
    const ref = refOf(parsed);
    if (ref !== undefined && keep.has(ref)) return false;
    const hidden = parsed.attrs.includes("aria-hidden");
    const context = hidden ? [...said, ...near(siblings, at)] : said;
    const repeated = own.every(
      (text) => within(text, context) || (hidden && !/[\p{L}\p{N}]/u.test(text)),
    );
    if (repeated) found.add(node);
    return repeated;
  };
  nodes.forEach((node, at) => visit(node, [], nodes, at));
  return found;
}

/** A same-origin address as its path, which reads the same against the observed page. */
function shortUrl(line: string, origin: string | undefined) {
  if (origin === undefined) return line;
  const match = /^(\s*- \/url: )(.*)$/u.exec(line);
  if (!match) return line;
  const raw = match[2]!;
  const quoted = raw.startsWith('"');
  let value: string;
  let url: URL;
  try {
    value = quoted ? z.string().parse(JSON.parse(raw)) : raw;
    url = new URL(value);
  } catch {
    return line;
  }
  if (url.origin !== origin || !value.startsWith(origin)) return line;
  const path = value.slice(origin.length) || "/";
  if (!path.startsWith("/")) return line;
  return `${match[1]}${quoted ? JSON.stringify(path) : path}`;
}

/**
 * The snapshot without bare wrappers, pointer cursors on controls, named elements' addresses,
 * or the origin of same-origin addresses. `keep` names refs whose lines stay whatever they carry, such as an element that
 * scrolls, which a scroll targets; `origin` is the page's.
 */
export function compactAria(
  snapshot: string,
  options: { keep?: ReadonlySet<string>; origin?: string } = {},
) {
  const keep = options.keep ?? new Set<string>();
  const roots = tree(snapshot.split("\n"));
  const repeated = repeats(roots, keep);
  const out: string[] = [];
  /** Emits the node's lines `shift` columns to the left; a dropped node's children take its place. */
  const emit = (nodes: Node[], shift: number) => {
    for (const node of nodes) {
      const own = compacted(node);
      if (own === "drop") continue;
      if (own === "lift") {
        emit(node.children, shift + node.children[0]!.indent - node.indent);
        continue;
      }
      let line = node.line.slice(Math.min(shift, node.indent));
      if (node.parsed && CONTROL_ROLES.has(node.parsed.role))
        line = line.replace(" [cursor=pointer]", "");
      // A line whose children all went says nothing follows it.
      if ((node.children.length || node.addressed) && !shownLines(node).length)
        line = line.replace(/:$/u, "");
      out.push(shortUrl(line, options.origin));
      emit(node.children, shift);
    }
  };
  /** Whether a node goes, gives way to its children, or stays, judged after its children are. */
  const memo = new Map<Node, "drop" | "lift" | "keep">();
  const compacted = (node: Node): "drop" | "lift" | "keep" => {
    const known = memo.get(node);
    if (known) return known;
    let verdict: "drop" | "lift" | "keep" = "keep";
    if (repeated.has(node)) verdict = "drop";
    else if (clickableWrapper(node, keep)) {
      // A pointer cursor on a wrapper of one control says only that the control is clickable.
      const shown = shownLines(node);
      if (shown.length === 1 && CONTROL_ROLES.has(shown[0]!.parsed!.role)) verdict = "lift";
    } else if (bare(node, keep)) {
      const role = node.parsed!.role;
      // What the node holds once its own children are compacted: an empty wrapper inside it
      // leaves no line for it to group.
      const held = shownLines(node).length;
      if (held === 0) verdict = EMPTY.has(role) ? "drop" : "keep";
      // A table's row groups (its head and body) hold rows the table already groups.
      else if (role === "rowgroup" || (held === 1 && WRAPPERS.has(role))) verdict = "lift";
    }
    memo.set(node, verdict);
    return verdict;
  };
  /** The nodes whose lines a node's children leave in its place. */
  const shownLines = (node: Node): Node[] =>
    node.children.flatMap((child) =>
      compacted(child) === "drop" ? [] : compacted(child) === "lift" ? shownLines(child) : [child],
    );
  emit(roots, 0);
  return out.join("\n");
}

/** A wrapper with a pointer cursor and nothing else of its own. */
function clickableWrapper(node: Node, keep: ReadonlySet<string>) {
  const { parsed } = node;
  if (!parsed || !WRAPPERS.has(parsed.role) || !parsed.attrs.includes("cursor=pointer"))
    return false;
  if (parsed.name !== undefined || parsed.value !== undefined) return false;
  if (!parsed.attrs.every((attr) => attr.startsWith("ref=") || attr === "cursor=pointer"))
    return false;
  const ref = refOf(parsed);
  if (ref !== undefined && keep.has(ref)) return false;
  return node.children.every((child) => child.parsed !== undefined);
}

/** Elements scanned per frame, so a huge document costs a bounded amount of layout reads. */
const MAX_ELEMENTS = 30_000;
const refsSchema = z.array(z.string());

/** The refs of elements that scroll their own content, which a scroll targets by ref. */
export async function scrollingRefs(page: Page, refs: readonly string[]): Promise<Set<string>> {
  if (!refs.length) return new Set();
  const frames = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        return refsSchema.parse(
          await evaluateIsolated(frame, scrollers, { refs, maxElements: MAX_ELEMENTS }),
        );
      } catch {
        return [];
      }
    }),
  );
  return new Set(frames.flat());
}

const REF = /\[ref=([^\]\s]+)\]/u;

/** The snapshot with `[scrollable]` after the ref of each element in `scrolling`. */
export function markScrollable(snapshot: string, scrolling: ReadonlySet<string>) {
  if (!scrolling.size) return snapshot;
  return snapshot
    .split("\n")
    .map((line) => {
      const ref = REF.exec(line)?.[1];
      return ref !== undefined && scrolling.has(ref)
        ? line.replace(`[ref=${ref}]`, `[ref=${ref}] [scrollable]`)
        : line;
    })
    .join("\n");
}

/**
 * Runs in the page: the shown refs of elements whose overflow scrolls. The document scrolls
 * without a ref, so its root and body, which can carry its scrolling, are not counted.
 */
function scrollers(input: { refs: readonly string[]; maxElements: number }) {
  const shown = new Set(input.refs);
  const found: string[] = [];
  const page = new Set([document.documentElement, document.body, document.scrollingElement]);
  let scanned = 0;
  const visit = (scope: Document | ShadowRoot) => {
    for (const element of scope.querySelectorAll("*")) {
      if (++scanned > input.maxElements) return;
      if (element.shadowRoot) visit(element.shadowRoot);
      if (page.has(element)) continue;
      // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
      const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
      if (ref === undefined || !shown.has(ref)) continue;
      const style = getComputedStyle(element);
      const scrolls = (overflow: string) => ["auto", "scroll", "overlay"].includes(overflow);
      if (
        (scrolls(style.overflowY) && element.scrollHeight > element.clientHeight + 1) ||
        (scrolls(style.overflowX) && element.scrollWidth > element.clientWidth + 1)
      )
        found.push(ref);
    }
  };
  visit(document);
  return found;
}

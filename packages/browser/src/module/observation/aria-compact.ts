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
const WRAPPERS = new Set(["generic", "group", "none", "presentation", "listitem", "cell"]);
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

type Node = { line: string; indent: number; parsed?: AriaLine; children: Node[] };

function tree(lines: string[]) {
  const root: Node = { line: "", indent: -1, children: [] };
  const open: Node[] = [root];
  for (const line of lines) {
    const indent = line.search(/\S/);
    const node: Node = { line, indent, parsed: parseAriaLine(line), children: [] };
    while (open.length > 1 && open.at(-1)!.indent >= indent) open.pop();
    open.at(-1)!.children.push(node);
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
 * The snapshot without bare wrappers, pointer cursors on controls, or the origin of same-origin
 * addresses. `keep` names refs whose lines stay whatever they carry, such as an element that
 * scrolls, which a scroll targets; `origin` is the page's.
 */
export function compactAria(
  snapshot: string,
  options: { keep?: ReadonlySet<string>; origin?: string } = {},
) {
  const keep = options.keep ?? new Set<string>();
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
    if (bare(node, keep)) {
      const role = node.parsed!.role;
      // What the node holds once its own children are compacted: an empty wrapper inside it
      // leaves no line for it to group.
      const held = shownCount(node);
      if (held === 0) verdict = EMPTY.has(role) ? "drop" : "keep";
      // A table's row groups (its head and body) hold rows the table already groups.
      else if (role === "rowgroup" || (held === 1 && WRAPPERS.has(role))) verdict = "lift";
    }
    memo.set(node, verdict);
    return verdict;
  };
  /** How many lines a lifted node puts in its place. */
  const shownCount = (node: Node): number =>
    node.children.reduce(
      (count, child) =>
        count +
        (compacted(child) === "drop" ? 0 : compacted(child) === "lift" ? shownCount(child) : 1),
      0,
    );
  emit(tree(snapshot.split("\n")), 0);
  return out.join("\n");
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

/** Runs in the page: the shown refs of elements whose overflow scrolls. */
function scrollers(input: { refs: readonly string[]; maxElements: number }) {
  const shown = new Set(input.refs);
  const found: string[] = [];
  let scanned = 0;
  const visit = (scope: Document | ShadowRoot) => {
    for (const element of scope.querySelectorAll("*")) {
      if (++scanned > input.maxElements) return;
      if (element.shadowRoot) visit(element.shadowRoot);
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

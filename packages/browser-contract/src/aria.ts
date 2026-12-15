/**
 * Reading Playwright's AI aria snapshot (`ariaSnapshot({ mode: "ai" })`), the page text every
 * browser tool shows: a YAML-like tree such as
 *
 *   - textbox "What ZIP Code are you mailing from?" [ref=f7e42]: "77449"
 *   - combobox "Time" [ref=f7e55]:
 *     - option "before 6:00 a.m." [selected]
 *
 * Refs (`e12`, or `f7e42` inside an iframe) resolve through `aria-ref=` locators. The task
 * browser adds `[column=2/7 "09.29 K"]` after the ref of an element laid out in a column that
 * reading in order would misplace, and `[offscreen]` after the ref of one laid out outside the
 * page, as a closed drawer's or filter sheet's items are. A control whose name is empty or shared
 * with another carries `[hint="icon:trash in:Blue mug $12"]`, what tells it apart, which is never
 * part of its name. `[scrollable]` marks an element that scrolls its own content, such as a
 * list in a side panel, which a scroll targets by ref.
 */

export type AriaLine = {
  indent: number;
  role: string;
  name?: string;
  /** Bracketed attributes without their brackets: `ref=e12`, `checked`, `level=2`. */
  attrs: string[];
  value?: string;
};

export function parseAriaLine(raw: string): AriaLine | undefined {
  const indent = raw.search(/\S/);
  let text = raw.trim();
  if (!text.startsWith("- ")) return undefined;
  text = text.slice(2);
  // YAML quotes lines that contain a colon: - 'link "a: b" [ref=e7]':, and so a line with a value:
  // - 'generic "Departure time: 10:25 AM." [ref=e9]': 10:25 AM
  const quoted = /^'((?:[^']|'')*)'(:(?:\s.*)?)?$/.exec(text);
  if (quoted) text = quoted[1]!.replaceAll("''", "'") + (quoted[2] ?? "");
  const match =
    /^([a-z]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[(?:[^\]"]|"(?:[^"\\]|\\.)*")*\])*)(?::\s*(.*))?$/.exec(
      text,
    );
  if (!match) return undefined;
  return {
    indent,
    role: match[1]!,
    name: match[2] === undefined ? undefined : quotedString(`"${match[2]}"`),
    attrs: [...(match[3] ?? "").matchAll(/\[((?:[^\]"]|"(?:[^"\\]|\\.)*")*)\]/g)].map(
      (attr) => attr[1]!,
    ),
    // YAML quotes values that would otherwise read as numbers or keywords: "77449".
    value: match[4] ? quotedString(match[4].trim()) || undefined : undefined,
  };
}

function quotedString(value: string) {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? parsed : value;
  } catch {
    return value;
  }
}

const INPUTS = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);

export type AriaElement = {
  ref: string;
  role: string;
  name: string;
  value?: string;
  /** `checked`, `expanded`, `selected`, `pressed`, `active`, `disabled` and the like. */
  states: string[];
  /** A native select's or listbox's option labels, which a select action takes. */
  options: string[];
};

/** Every element that carries a ref, in page order, with its name, value and options. */
export function ariaElements(snapshot: string): AriaElement[] {
  const lines = snapshot.split("\n").map(parseAriaLine);
  const elements: AriaElement[] = [];
  lines.forEach((line, at) => {
    const ref = line?.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
    if (!line || !ref) return;
    const children: AriaLine[] = [];
    for (let index = at + 1; index < lines.length; index++) {
      const next = lines[index];
      if (!next) continue;
      if (next.indent <= line.indent) break;
      children.push(next);
    }
    const options = children
      .filter((child) => child.role === "option" && child.name)
      .map((child) => child.name!);
    // Text after the colon is an input's value, and any other element's content.
    const content = (entry: AriaLine) => (INPUTS.has(entry.role) ? undefined : entry.value);
    const childIndent = children[0]?.indent;
    const containedName = children
      .filter((child) => child.indent === childIndent)
      .map((child) => child.name ?? content(child))
      .filter(Boolean)
      .join(" ");
    let value: string | undefined;
    if (options.length) value = children.find((child) => child.attrs.includes("selected"))?.name;
    else if (INPUTS.has(line.role))
      value =
        line.value ??
        children.find((child) => child.role === "text" && child.indent === children[0]?.indent)
          ?.value;
    elements.push({
      ref,
      role: line.role,
      // An unnamed control is named by what it contains: a menu item wrapping "Calculate a Price".
      name: line.name ?? content(line) ?? (containedName || ""),
      value,
      states: line.attrs.filter(
        (attr) =>
          !attr.startsWith("ref=") &&
          !attr.startsWith("cursor") &&
          !attr.startsWith("column=") &&
          !attr.startsWith("hint="),
      ),
      options,
    });
  });
  return elements;
}

/**
 * What a snapshot search looks for: text, matched without regard to case, or a regular expression
 * written `/pattern/flags`, such as `/total|subtotal/i`. Throws on an expression that does not
 * compile.
 */
export function snapshotSearch(
  query: string,
): { shown: string } & ({ text: string } | { source: string; flags: string }) {
  const regex = /^\/(.+)\/([imsu]*)$/su.exec(query);
  if (!regex) return { text: query.toLowerCase(), shown: JSON.stringify(query) };
  const [, source, flags] = regex;
  // Compiled only to refuse one that does not compile; the search runs it where it can be stopped.
  new RegExp(source!, flags);
  return { source: source!, flags: flags!, shown: query };
}

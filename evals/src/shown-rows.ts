import type { Page } from "patchright";
import { SNAPSHOT_REF } from "@quietlabs/browser-contract";
import {
  ariaObservation,
  ARIA_PAGE_CHARACTERS,
} from "../../packages/browser/src/module/observation/aria-observation";

// Restricted synthetic subset of a single AI snapshot. Identity comes from host nodes
// before serialization. No caller-supplied snapshot strings or second page reads.
type Node = {
  ref: string;
  role: "button" | "link" | "heading" | "paragraph" | "generic";
  name: string;
};
export async function shownRows(
  nodes: readonly Node[],
  tag: string,
  page: number,
  redact: (text: string) => string,
) {
  const seen = new Set<string>();
  const shown: Node[] = [];
  const expected: string[] = [];
  let part = 0,
    size = 0;
  const lines: string[] = [];
  for (const { ref, role, name } of nodes) {
    if (
      !/^[\w-]+$/u.test(tag) ||
      !SNAPSHOT_REF.test(ref) ||
      ref.includes(":") ||
      seen.has(ref) ||
      !/^(button|link|heading|paragraph|generic)$/u.test(role)
    )
      throw new Error("Invalid source row");
    seen.add(ref);
    const line = (value: string) =>
      `- ${role}${value ? " " + JSON.stringify(value) : ""} [ref=${ref}]`;
    lines.push(line(name));
    const clean = redact(name);
    // Independent projection for flat leaves only. The rendered page can veto
    // this projection, but can never supply an identity, name or permission.
    if (!name && (role === "generic" || role === "paragraph")) continue;
    const rendered = line(clean);
    if (size && size + rendered.length + 1 > ARIA_PAGE_CHARACTERS) {
      part++;
      size = 0;
    }
    size += rendered.length + 1;
    if (part === page) {
      shown.push({ ref: `${tag}:${ref}`, role, name: clean });
      expected.push(rendered);
    }
  }
  const fixture = {
    locator: () => ({
      waitFor: async () => {},
      ariaSnapshot: async () => lines.join("\n"),
      innerText: async () => "",
    }),
    url: () => "https://shop.test/",
    frames: () => [],
    evaluate: async () => [],
    mainFrame: () => ({ evaluate: async () => [] }),
  } as unknown as Page;
  const result = await ariaObservation(
    fixture,
    { tab: "k1", page, full: false, labels: false, screenshot: false },
    undefined,
    redact,
  );
  if (result.page !== page) throw new Error("Missing page");
  if (result.text !== expected.join("\n")) throw new Error("Unbound row");
  return shown;
}

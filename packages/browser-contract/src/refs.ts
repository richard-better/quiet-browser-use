/**
 * The refs an observation shows the model, `[ref=k3:e12]`, and the only forms a page tool takes:
 *
 * - `e12`, an element of the page's aria snapshot, or `f3e12` inside a frame, as Playwright
 *   numbers them for `aria-ref=` locators;
 * - `vw1`, a human-verification widget the aria snapshot cannot show, which the task browser adds
 *   ({@link verificationRef});
 *
 * each tagged by the task browser with the tab and document it was read in, `k3:e12`
 * ({@link tagSnapshotRefs}). The browser that writes refs and every tool that reads them share
 * these, so a ref the model was shown is always one it can use.
 */

const ELEMENT = String.raw`(?:f\d+)?e\d+|vw\d+`;
const TAGGED = String.raw`(?:[\w-]+:)?(?:${ELEMENT})`;

/** A whole ref: `e12`, `f3e12`, `vw1`, or any of them tagged, `k3:e12`. */
export const SNAPSHOT_REF = new RegExp(`^${TAGGED}$`);

/** Why a value is not a ref, with the forms one takes. */
export const SNAPSHOT_REF_HINT =
  "A ref from the latest snapshot, such as e12, f3e12, vw1 or k3:e12";

const FIRST_REF = new RegExp(TAGGED);
const UNTAGGED_MARK = new RegExp(String.raw`\[ref=(${ELEMENT})\]`, "g");
const MARK = new RegExp(String.raw`^\[ref=(${TAGGED})\]$`);

/** The ref of the `index`th verification widget on a page, counted from 1. */
export function verificationRef(index: number) {
  return `vw${index}`;
}

/** The first ref in text a model copied, such as `[ref=k3:e12]` or `ref=e12`. */
export function findSnapshotRef(text: string) {
  return FIRST_REF.exec(text)?.[0];
}

/** The ref of a line that is only a ref mark, `[ref=k3:e12]`. */
export function refOfMark(line: string) {
  return MARK.exec(line.trim())?.[1];
}

/** Snapshot text with each untagged ref mark tagged: `[ref=e12]` becomes `[ref=k3:e12]`. */
export function tagSnapshotRefs(text: string, tag: string) {
  return text.replaceAll(UNTAGGED_MARK, `[ref=${tag}:$1]`);
}

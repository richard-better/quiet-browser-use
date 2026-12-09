/**
 * Finding a page_act action's element by its role and name instead of a ref, in the page the
 * action before it left: the page and what that action changed on it (`resolveNamed` in the
 * browser contract, which the browser's batch uses too).
 */
import { resolveNamed as resolveInTexts, type NamedTarget } from "@quietlabs/browser-contract";
import type { Snapshot } from "../actions";

export type { NamedTarget };

export function resolveNamed(
  page: Pick<Snapshot, "full" | "effect">,
  target: NamedTarget,
  typing: boolean,
) {
  const found = resolveInTexts([page.full, page.effect?.changed ?? ""], target, typing);
  return "ref" in found ? { ref: found.ref } : found;
}

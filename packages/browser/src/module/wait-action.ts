import type { BrowserAction } from "@quietlabs/browser-contract";
import type { ElementHandle, Page } from "patchright";
import { ActionRefused } from "./form-actions";

export async function waitForCondition(
  page: Page,
  action: Extract<BrowserAction, { type: "wait" }>,
  target: ElementHandle | undefined,
  timeout: number,
  guard: () => void,
  settled: (timeout: number) => Promise<boolean>,
) {
  if (
    [action.text !== undefined, action.url !== undefined, !!target, !!action.settle].filter(Boolean)
      .length !== 1 ||
    (action.gone !== undefined && !action.text) ||
    (action.state !== undefined && !target) ||
    (target && !action.state) ||
    (action.urlRegex !== undefined && !action.url)
  )
    throw new ActionRefused(
      "Choose one wait: text (optional gone), url (optional urlRegex), target and state, or settle:true.",
    );
  const limit = action.timeoutMs ?? timeout;
  let url: RegExp | undefined;
  if (action.url) {
    try {
      url = action.urlRegex
        ? new RegExp(action.url)
        : new RegExp(
            `^${action.url
              .split(/(\*\*|\*)/)
              .map((part) =>
                part === "**"
                  ? ".*"
                  : part === "*"
                    ? "[^/]*"
                    : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
              )
              .join("")}$`,
          );
    } catch {
      throw new ActionRefused("Invalid URL regular expression.");
    }
  }
  const deadline = performance.now() + limit;
  do {
    guard();
    if (action.settle) {
      if (await settled(limit)) return;
      break;
    }
    if (url?.test(page.url())) return;
    if (action.text) {
      const matches = page.getByText(action.text, { exact: false });
      const visible = await Promise.all((await matches.all()).map((node) => node.isVisible()));
      if (action.gone ? !visible.some(Boolean) : visible.some(Boolean)) return;
    }
    if (target) {
      const ready =
        action.state === "visible"
          ? await target.isVisible()
          : action.state === "hidden"
            ? !(await target.isVisible())
            : action.state === "enabled"
              ? await target.isEnabled()
              : await target.isChecked();
      if (ready) return;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(50, Math.max(0, deadline - performance.now()))),
    );
  } while (performance.now() < deadline);
  const seconds = `${limit / 1000} s`;
  const missed = action.text
    ? action.gone
      ? `Text "${action.text}" was still visible after ${seconds}.`
      : `Text "${action.text}" did not appear within ${seconds}.`
    : action.url
      ? `The URL did not match "${action.url}" within ${seconds}; it is ${page.url()}.`
      : action.settle
        ? `The page did not settle within ${seconds}.`
        : `The target did not become ${action.state} within ${seconds}.`;
  throw new ActionRefused(`${missed} Check the page or try a different condition.`);
}

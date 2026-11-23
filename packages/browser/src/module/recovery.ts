import type { BrowserAction } from "@quietlabs/browser-contract";

/**
 * What makes two actions the same attempt: the action with its target, but not the screenshot a
 * visual action was aimed on, since every retry takes a new one, and with its point rounded to a
 * few pixels. A ref names one element for its document's life, so a ref is the element.
 */
export function attemptKey(action: BrowserAction | readonly BrowserAction[] | unknown): string {
  const one = (item: unknown) => {
    if (typeof item !== "object" || item === null) return item;
    const { screenshot: _screenshot, ...rest } = item as Record<string, unknown>;
    const near = (value: unknown) => (typeof value === "number" ? Math.round(value / 8) : value);
    if ("x" in rest) return { ...rest, x: near(rest.x), y: near(rest.y) };
    return rest;
  };
  return JSON.stringify(Array.isArray(action) ? action.map(one) : one(action));
}

/**
 * Stops an action that keeps having no effect. A read can inspect uncertain effects but cannot
 * replenish an action's attempts.
 */
export class BrowserRecovery {
  /** Attempts without visible progress, by `attemptKey`; any progress clears them all. */
  private unproductive = new Map<string, number>();
  private inspectRequired = false;
  private coveredClicks = new Map<string, number>();
  /**
   * The dialog the uncertain action opened, if it opened one. The open dialog is that action's
   * observed effect, and the page takes no other input until it is resolved, so accepting or
   * dismissing it continues the action instead of repeating it. Its id is fresh for each dialog,
   * so a call that names it has seen the result that showed it.
   */
  private openedDialog: string | undefined;
  /**
   * Why the next action may not run. The same action tried three times without visible progress
   * is refused, but not a navigation, which is how a task gets unstuck, and not a different
   * action: trying another control, another locator or a point on a screenshot is how a task
   * works around a control that does not respond. The task decides what to do, and only it asks
   * the owner for help (browser_handoff), so a stuck page never waits on them. `dialog` is the id
   * a dialog action resolves; after an uncertain action it is the one input that needs no fresh
   * observation first, and only for the dialog that action opened.
   */
  beforeAction(
    key: string,
    navigating = false,
    dialog?: string,
  ): { status: "failed"; message: string } | undefined {
    const continuesUncertain =
      this.inspectRequired && dialog !== undefined && dialog === this.openedDialog;
    if (this.inspectRequired && !continuesUncertain)
      return {
        status: "failed",
        message:
          "An uncertain action requires a fresh observation of its effects before any further input.",
      };
    if ((this.unproductive.get(key) ?? 0) >= 3 && !navigating)
      return {
        status: "failed",
        message:
          "This exact action was tried three times, the initial action and two recovery attempts, and made no observable progress. Do not repeat it. Try another way: a different control or locator, a point on a fresh screenshot, keyboard input, the site's search, a URL the page links to, or another page; or report the blocker if those fail too. Hand the tab to the owner only for a step only they can take.",
      };
    // The dialog action's own result decides whether its effects need inspecting.
    if (continuesUncertain) this.observed();
    return undefined;
  }
  /** Two covered refusals are enough: the next click tests what actually receives the pointer. */
  retryCoveredClick(key: string) {
    const attempts = (this.coveredClicks.get(key) ?? 0) + 1;
    this.coveredClicks.set(key, attempts);
    return attempts >= 3;
  }
  observed() {
    this.inspectRequired = false;
    this.openedDialog = undefined;
  }
  /** `openedDialog` is the id of a dialog that opened during the action, if one did. */
  result(
    key: string,
    status: string,
    changed: boolean,
    failureCode?: string,
    openedDialog?: string,
  ) {
    if (status === "failed" && failureCode === "stale_target") return;
    if (status === "uncertain") {
      this.inspectRequired = true;
      this.openedDialog = openedDialog;
    }
    if (status === "succeeded" && changed) {
      this.unproductive.clear();
      this.coveredClicks.clear();
    } else this.unproductive.set(key, (this.unproductive.get(key) ?? 0) + 1);
  }
  resume() {
    this.unproductive.clear();
    this.coveredClicks.clear();
    this.inspectRequired = false;
    this.openedDialog = undefined;
  }
}

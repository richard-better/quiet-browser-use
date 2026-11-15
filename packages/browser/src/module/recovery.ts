/** A read can inspect uncertain effects but cannot replenish the action budget. */
export class BrowserRecovery {
  private unproductive = 0;
  private inspectRequired = false;
  /**
   * The dialog the uncertain action opened, if it opened one. The open dialog is that action's
   * observed effect, and the page takes no other input until it is resolved, so accepting or
   * dismissing it continues the action instead of repeating it. Its id is fresh for each dialog,
   * so a call that names it has seen the result that showed it.
   */
  private openedDialog: string | undefined;
  /**
   * Why the next action may not run. Three actions without visible progress stop further input on
   * the page, but not a navigation, which is how a task gets unstuck; the task decides what to do,
   * and only it asks the owner for help (browser_handoff), so a stuck page never waits on them.
   * `dialog` is the id a dialog action resolves; after an uncertain action it is the one input
   * that needs no fresh observation first, and only for the dialog that action opened.
   */
  beforeAction(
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
    if (this.unproductive >= 3 && !navigating)
      return {
        status: "failed",
        message:
          "The initial action and two recovery attempts made no observable progress. Try another way: open a different page, or report the blocker. Hand the tab to the owner only for a step only they can take.",
      };
    // The dialog action's own result decides whether its effects need inspecting.
    if (continuesUncertain) this.observed();
    return undefined;
  }
  observed() {
    this.inspectRequired = false;
    this.openedDialog = undefined;
  }
  /** `openedDialog` is the id of a dialog that opened during the action, if one did. */
  result(status: string, changed: boolean, failureCode?: string, openedDialog?: string) {
    if (status === "failed" && failureCode === "stale_target") return;
    if (status === "uncertain") {
      this.inspectRequired = true;
      this.openedDialog = openedDialog;
    }
    if (status === "succeeded" && changed) this.unproductive = 0;
    else this.unproductive++;
  }
  resume() {
    this.unproductive = 0;
    this.inspectRequired = false;
    this.openedDialog = undefined;
  }
}

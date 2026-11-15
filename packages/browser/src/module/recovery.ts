/** A read can inspect uncertain effects but cannot replenish the action budget. */
export class BrowserRecovery {
  private unproductive = 0;
  private inspectRequired = false;
  /**
   * Why the next action may not run. Three actions without visible progress stop further input on
   * the page, but not a navigation, which is how a task gets unstuck; the task decides what to do,
   * and only it asks the owner for help (browser_handoff), so a stuck page never waits on them.
   */
  beforeAction(navigating = false): { status: "failed"; message: string } | undefined {
    if (this.inspectRequired)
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
    return undefined;
  }
  observed() {
    this.inspectRequired = false;
  }
  result(status: string, changed: boolean, failureCode?: string) {
    if (status === "failed" && failureCode === "stale_target") return;
    if (status === "uncertain") this.inspectRequired = true;
    if (status === "succeeded" && changed) this.unproductive = 0;
    else this.unproductive++;
  }
  resume() {
    this.unproductive = 0;
    this.inspectRequired = false;
  }
}

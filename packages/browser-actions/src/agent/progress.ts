import type { AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { BrowserAction } from "../actions";
import type { PageToolDetails } from "./tools";

/** Recovery hints only. Repeating a read or a click can be intentional. */
export class PageProgress {
  private readonly reads: string[] = [];
  private readonly obstacles: (string | undefined)[] = [];
  private image?: string;
  private point?: { x: number; y: number };
  notice?: string;

  observe(
    result: AgentTurnContext["toolResults"][number],
    input: Record<string, unknown> | undefined,
  ) {
    const { ok, observation, url } = (result.details as Partial<PageToolDetails> | undefined) ?? {};
    this.notice = undefined;
    if (
      ok &&
      (typeof observation === "string" || ["page_read", "page_find"].includes(result.toolName))
    ) {
      const read = JSON.stringify(result.content);
      this.reads.push(read);
      if (this.reads.length > 6) this.reads.shift();
      if (this.reads.filter((entry) => entry === read).length >= 3)
        this.notice =
          "Repeated reads returned the same evidence. Use the results already shown, change your approach, or report what is missing.";
    } else this.reads.length = 0;

    // A changed script can keep reaching the same failed step, even with reads in between.
    const reason =
      result.toolName === "page_run" && ok === false
        ? result.content.find((part) => part.type === "text")?.text.split("\n", 1)[0]
        : undefined;
    const obstacle = reason ? JSON.stringify([url, reason]) : undefined;
    if (obstacle && this.obstacles.includes(obstacle))
      this.notice =
        "You hit the same obstacle again. Inspect the visible controls or screenshot, then change how you reach the target. Avoid retrying a hidden control. If no route remains, report the blocker.";
    this.obstacles.push(obstacle);
    if (this.obstacles.length > 5) this.obstacles.shift();

    const pixels = result.content.find((part) => part.type === "image")?.data;
    const { x, y } = typeof observation === "object" ? observation : (input ?? {});
    if (
      ok &&
      (result.toolName === "page_click_at" || typeof observation === "object") &&
      typeof x === "number" &&
      typeof y === "number" &&
      pixels &&
      pixels === this.image
    ) {
      if (this.point && Math.hypot(x - this.point.x, y - this.point.y) <= 4)
        this.notice =
          "Nearby clicks left the screenshot unchanged twice. Check the focused element, use a different control or report the blocker.";
      this.point = { x, y };
    } else this.point = undefined;
    this.image = pixels;
  }
}

/** Detect repeated work across different scripts. A changed screenshot can be real
 * progress on a canvas, even when the accessibility tree stayed the same. */
export class VisualRecovery {
  private recent: (string | undefined)[] = [];
  private pixels?: string;
  private unchanged?: string;
  notice?: string;
  exhausted = false;

  observe(action: BrowserAction | undefined, pixels?: string) {
    const target =
      action?.type === "type"
        ? "field:" + action.ref
        : action?.type === "click_at"
          ? "point:" + action.x + "," + action.y
          : undefined;
    const repeated = target && this.recent.includes(target);
    const visual = pixels || action?.type === "click_at";
    this.recent.push(target ?? (visual ? "shot" : undefined));
    if (this.recent.length > 12) this.recent.shift();
    const images = this.recent.filter((x) => x === "shot" || x?.startsWith("point:")).length;
    const stalled = action?.type === "click_at" && pixels && pixels === this.pixels;
    if (stalled && this.unchanged === target && this.notice) this.exhausted = true;
    this.unchanged = stalled ? target : undefined;
    this.pixels = pixels;
    this.notice =
      repeated && images >= 3
        ? "Repeated edits or clicks on the same target after several screenshots. Check whether the task advanced. Try a different control or method once. If still stuck, report the partial result and blocker."
        : undefined;
  }
}

import type { AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { PageToolDetails } from "./tools";

/** Recovery hints only. Repeating a read or a click can be intentional. */
export class PageProgress {
  private readonly reads: string[] = [];
  private image?: string;
  private point?: { x: number; y: number };
  notice?: string;

  observe(
    result: AgentTurnContext["toolResults"][number],
    input: Record<string, unknown> | undefined,
  ) {
    const { ok, observation } = (result.details as Partial<PageToolDetails> | undefined) ?? {};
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

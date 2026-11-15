import { describe, expect, test } from "bun:test";
import { progressView } from "./progress";

describe("progressView", () => {
  test("stands at the active stage and names the next stage that is not skipped", () => {
    const view = progressView([
      { label: "Searched", state: "done" },
      { label: "Asked the seller", state: "current", detail: "Kleinanzeigen", time: "10:51" },
      { label: "Delivery", state: "skipped" },
      { label: "Pickup" },
    ]);
    expect(view).toMatchObject({
      currentIndex: 1,
      complete: false,
      stepLabel: "Step 2 of 4",
      currentSummary: "Kleinanzeigen · 10:51",
      next: "Pickup",
    });
  });

  test("without an active stage, stands at the first upcoming one", () => {
    const view = progressView([{ label: "A", state: "done" }, { label: "B" }, { label: "C" }]);
    expect(view?.stepLabel).toBe("Step 2 of 3");
    expect(view?.next).toBe("C");
  });

  test("is complete when every stage is done or skipped", () => {
    const view = progressView([
      { label: "Returned", state: "done" },
      { label: "Delivery", state: "skipped" },
      { label: "Refunded", state: "done", time: "Today" },
    ]);
    expect(view).toMatchObject({ complete: true, stepLabel: "Complete", currentIndex: 2 });
    expect(view?.next).toBeUndefined();
  });

  test("leaves out stages that cannot be drawn and is undefined when none remain", () => {
    const view = progressView([{ label: " " }, { state: "done" }, { label: "Kept", note: " " }]);
    expect(view?.stages).toEqual([
      {
        label: "Kept",
        state: "upcoming",
        detail: undefined,
        time: undefined,
        note: undefined,
        events: [],
      },
    ]);
    expect(progressView([{ label: "" }])).toBeUndefined();
  });

  test("is compact while only the current stage has facts, detailed once others do", () => {
    const current = { label: "Accepted", state: "current", detail: "Budapest 112", note: "Soon" };
    expect(progressView([current, { label: "Delivered" }])?.layout).toBe("compact");
    expect(
      progressView([
        { label: "Accepted", state: "done", time: "20 Oct" },
        { ...current, label: "Moving" },
      ])?.layout,
    ).toBe("detailed");
    expect(
      progressView([{ ...current, events: [{ time: "06:42", text: "Sorted" }] }])?.layout,
    ).toBe("detailed");
  });
});

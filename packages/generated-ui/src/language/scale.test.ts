import { describe, expect, test } from "bun:test";
import { safeColor, scaleView, swatchViews } from "./scale";

describe("scaleView", () => {
  test("sorts marks along the scale, clamps them and gives each its own row", () => {
    const view = scaleView([
      { label: "19grams", at: 140, tone: "warning" },
      { label: "KaffeBox", at: 10, tone: "pick" },
      { label: "The Barn", at: 50 },
    ]);
    expect(view?.marks.map(({ label, at, row }) => [label, at, row])).toEqual([
      ["KaffeBox", 10, 0],
      ["The Barn", 50, 1],
      ["19grams", 100, 2],
    ]);
  });

  test("keeps only safe track colours and falls back to a neutral track", () => {
    const marks = [{ label: "A", at: 1 }];
    expect(scaleView(marks, ["#e9d8b4", "url(x)", "#3b2416"])?.colors).toEqual([
      "#e9d8b4",
      "#3b2416",
    ]);
    expect(scaleView(marks, ["#fff"])?.colors).toHaveLength(2);
  });

  test("draws nothing without a usable mark", () => {
    expect(scaleView([{ label: " ", at: 3 }, { label: "B" }])).toBeUndefined();
  });
});

describe("swatchViews", () => {
  test("keeps named swatches and paints only hex colours", () => {
    expect(
      swatchViews([{ text: "Raspberry", color: "#d94a6a" }, { text: "Pecan", color: "red;x" }, {}]),
    ).toEqual([
      { text: "Raspberry", color: "#d94a6a" },
      { text: "Pecan", color: undefined },
    ]);
    expect(safeColor(" #ABC ")).toBe("#ABC");
  });
});

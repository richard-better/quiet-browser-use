import { describe, expect, test } from "bun:test";
import { chartValueFormat } from "./chart-values";
import { uiTextFallback } from "./fallback";
import { validateUiProgram } from "./program";

describe("chartValueFormat", () => {
  test("writes dollars as $ in every locale, not US$", () => {
    for (const locale of ["en-US", "en-GB", "en-CA"]) {
      const format = chartValueFormat("USD", locale);
      expect([format.exact(4400), format.unit]).toEqual(["$4,400", "$"]);
    }
    expect(chartValueFormat("USD", "en-US").compact(6000)).toBe("$6K");
    expect(chartValueFormat("USD", "en-GB").compact(6000)).toBe("$6k");
  });

  test("keeps the locale's placement and grouping around the short symbol", () => {
    const format = chartValueFormat("USD", "de-DE");
    expect(format.exact(4400)).toBe("4.400 $");
  });

  test("writes a currency's own short symbol and keeps a shared one apart", () => {
    const exact = (unit: string) => chartValueFormat(unit, "en-US").exact(4400);
    expect(["EUR", "GBP", "HUF", "PLN"].map(exact)).toEqual([
      "€4,400",
      "£4,400",
      "Ft 4,400",
      "zł 4,400",
    ]);
    // "$", "¥" and "kr" are also other currencies' short symbols.
    expect(["CAD", "AUD", "CNY", "SEK"].map(exact)).toEqual([
      "CA$4,400",
      "A$4,400",
      "CN¥4,400",
      "SEK 4,400",
    ]);
  });

  test("a unit that is not a currency follows the number", () => {
    expect(chartValueFormat("kg", "en-US").exact(12)).toBe("12 kg");
    expect(chartValueFormat("%", "en-US").compact(40)).toBe("40%");
    expect(chartValueFormat(undefined, "en-US").compact(1500)).toBe("1.5K");
  });

  test("a chart's plain-text fallback names money by its short symbol", () => {
    const program = validateUiProgram(
      'root = Chart(["Jul", "Aug"], [{name: "Paid", values: [5130, 3900]}], "bar", "Paid", null, "USD")',
      { allowedMutationTools: [], writes: false, queries: false },
    );
    expect(uiTextFallback(program, {})).toBe("Paid: Paid ($)");
  });
});

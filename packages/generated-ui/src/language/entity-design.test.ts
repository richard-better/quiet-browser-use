import { describe, expect, test } from "bun:test";
import {
  captionTotal,
  splitTitleVariant,
  allCardLike,
  brandTileView,
  defaultGaugeColors,
  gaugeView,
  listDrawsGauges,
  listReservesPhotoSlot,
  markView,
  statusViews,
  usesRichCard,
} from "./entity-design";

describe("gaugeView", () => {
  test("clamps the position and keeps only safe colours", () => {
    expect(gaugeView({ label: " Roast ", at: 140, colors: ["#fff", "red", "#000"] })).toEqual({
      label: "Roast",
      at: 100,
      colors: ["#fff", "#000"],
    });
  });

  test("an unknown position stays unknown and the default track applies", () => {
    expect(gaugeView({ label: "Roast", at: null })).toEqual({
      label: "Roast",
      at: undefined,
      colors: defaultGaugeColors,
    });
    expect(gaugeView({ label: "Roast", colors: ["#fff"] })?.colors).toEqual(defaultGaugeColors);
  });

  test("a gauge without a label is not drawn", () => {
    expect(gaugeView({ label: " ", at: 3 })).toBeUndefined();
    expect(gaugeView(undefined)).toBeUndefined();
  });
});

describe("listDrawsGauges", () => {
  test("draws gauges only when some card states a position", () => {
    expect(listDrawsGauges([{ label: "Roast" }, { label: "Light roast", at: null }])).toBe(false);
    expect(listDrawsGauges([{ label: "Roast" }, { label: "Roast", at: 0 }])).toBe(true);
    expect(listDrawsGauges([undefined, null])).toBe(false);
  });
});

describe("statusViews", () => {
  test("takes one status or the first two of a list, dropping empty text", () => {
    expect(statusViews({ icon: "delivery", text: "HU €18", tone: "positive" })).toEqual([
      { icon: "delivery", text: "HU €18", tone: "positive" },
    ]);
    expect(
      statusViews([
        { text: "Arrives by 1 Dec" },
        { text: " " },
        { text: "Order by 20 Nov" },
        { text: "Third" },
      ]),
    ).toEqual([
      { icon: "none", text: "Arrives by 1 Dec", tone: "normal" },
      { icon: "none", text: "Order by 20 Nov", tone: "normal" },
    ]);
  });

  test("draws nothing without a status", () => {
    expect(statusViews(undefined)).toEqual([]);
  });
});

describe("markView", () => {
  test("cuts to three upper-case letters and falls back to near-black", () => {
    expect(markView("nubra", "#0a5")).toEqual({ text: "NUB", color: "#0a5" });
    expect(markView("NU", "blue")).toEqual({ text: "NU", color: "#1d1d1f" });
    expect(markView("  ", "#fff")).toBeUndefined();
  });
});

describe("usesRichCard", () => {
  test("a photo, a mark, a gauge, a status or a colour strip asks for the design 4 card", () => {
    expect(usesRichCard({ image: "https://shop.example/a.jpg" })).toBe(true);
    expect(usesRichCard({ mark: "NU" })).toBe(true);
    expect(usesRichCard({ swatchStyle: "strip" })).toBe(true);
    expect(usesRichCard({ swatchStyle: "dots" })).toBe(false);
    expect(usesRichCard({})).toBe(false);
  });
});

describe("brandTileView", () => {
  test("draws the mark in its colour on a light tint of that colour", () => {
    expect(brandTileView({ title: "Soma", mark: "so", markColor: "#c2410c" })).toEqual({
      text: "SO",
      background: "#c2410c24",
      foreground: "#c2410c",
    });
    expect(brandTileView({ title: "Soma", mark: "so", markColor: "#c40" }).background).toBe(
      "#cc440024",
    );
  });

  test("a mark colour too light to read on its own tint gets dark letters", () => {
    expect(brandTileView({ title: "Pale", mark: "PA", markColor: "#f5e6b8" })).toEqual({
      text: "PA",
      background: "#f5e6b824",
      foreground: "#171717",
    });
  });

  test("gives a missing or grey colour a palette colour picked from the name, and title initials", () => {
    const missing = brandTileView({ title: "Terraform Hure", markColor: "red" });
    expect(missing.text).toBe("TH");
    expect(missing.background).toMatch(/^#[0-9a-f]{6}24$/);
    expect(missing.foreground).not.toBe("#171717");
    // The same name always gets the same colour, and a near-black mark is treated as missing.
    expect(brandTileView({ title: "Terraform Hure" })).toEqual(missing);
    expect(brandTileView({ title: "Terraform Hure", markColor: "#282828" })).toEqual(missing);
  });
});

describe("listReservesPhotoSlot", () => {
  test("one https photo source is enough, and the source decides rather than the load", () => {
    expect(listReservesPhotoSlot([undefined, "https://a.example/p.jpg"])).toBe(true);
    expect(listReservesPhotoSlot([null, "", "http://a.example/p.jpg"])).toBe(false);
    expect(listReservesPhotoSlot([])).toBe(false);
  });
});

describe("allCardLike", () => {
  test("is true only when every child draws its own card", () => {
    expect(allCardLike(["Flight", "Flight"])).toBe(true);
    expect(allCardLike(["Flight", "Text"])).toBe(false);
    expect(allCardLike(["Flight", undefined])).toBe(false);
    expect(allCardLike([])).toBe(false);
  });
});

describe("splitTitleVariant", () => {
  test("splits the variant after the last separator", () => {
    expect(splitTitleVariant("Limitless Oversized Tee · Black")).toEqual({
      name: "Limitless Oversized Tee",
      variant: "Black",
    });
    expect(splitTitleVariant("GymBeam · TRN · Black")).toEqual({
      name: "GymBeam · TRN",
      variant: "Black",
    });
  });

  test("a title without one is all name", () => {
    expect(splitTitleVariant("TRN Shorts")).toEqual({ name: "TRN Shorts", variant: undefined });
  });
});

describe("captionTotal", () => {
  test("finds an amount that opens a caption, in any common currency form", () => {
    expect(captionTotal("18,770 Ft for all three, before delivery")).toEqual({
      amount: "18,770 Ft",
      rest: " for all three, before delivery",
    });
    expect(captionTotal("€36 for both")?.amount).toBe("€36");
    expect(captionTotal("$1,200 total")?.amount).toBe("$1,200");
    expect(captionTotal("36 EUR for both")?.amount).toBe("36 EUR");
    expect(captionTotal("18 770 Ft összesen")?.amount).toBe("18 770 Ft");
  });

  test("a caption that opens with a count or words has none", () => {
    expect(captionTotal("Prices exclude delivery")).toBeUndefined();
    expect(captionTotal("3 pairs each")).toBeUndefined();
    expect(captionTotal("2 Black tees")).toBeUndefined();
  });
});

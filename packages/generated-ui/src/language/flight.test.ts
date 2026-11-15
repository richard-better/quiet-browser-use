import { describe, expect, test } from "bun:test";
import {
  durationMinutes,
  flightMapLegs,
  flightNumbers,
  flightPriceNote,
  flightView,
  longestSiblingFlightMinutes,
  siblingFlightsMap,
  splitWhen,
  stopLabelPlacements,
} from "./flight";

describe("flightView", () => {
  test("joins stops with their detail and marks a leg without duration or stops unverified", () => {
    const view = flightView([
      { label: "Out", from: "BUD", to: "YYC", stops: "1 stop", stopsDetail: "KEF · self-transfer" },
      { label: "Return", from: "YYC", to: "BUD", when: "Mon 24 May", carriers: " " },
    ]);
    expect(view.legs.map((leg) => [leg.verified, leg.stopsLine, leg.carriers])).toEqual([
      [true, "1 stop · KEF · self-transfer", undefined],
      [false, "", undefined],
    ]);
  });

  test("puts the extras on one line that is a warning when any extra is", () => {
    const view = flightView(
      [{ label: "Out", from: "A", to: "B" }],
      [{ text: "No cabin bag", kind: "excluded", warning: true }, { text: "Transfer extra" }],
    );
    expect(view.extrasLine).toBe("No cabin bag · Transfer extra");
    expect(view.extrasWarning).toBe(true);
    expect(view.extras[1]?.kind).toBe("unknown");
  });

  test("reads a skipped legs or extras argument as empty", () => {
    expect(flightView([{ label: "Out", from: "A", to: "B" }], null).extras).toEqual([]);
    expect(flightView(null).legs).toEqual([]);
  });

  test("leaves out legs and extras that cannot be drawn", () => {
    const view = flightView([{ label: " ", from: "A", to: "B" }, { from: "A" }], [{ text: "" }]);
    expect(view.legs).toEqual([]);
    expect(view.extras).toEqual([]);
  });

  test("draws stops from via, flags self-transfers and airport changes, and scales legs", () => {
    const view = flightView([
      {
        label: "Out",
        from: "BUD",
        to: "YYC",
        duration: "26h 30m",
        via: [{ airport: "KEF", selfTransfer: true }],
      },
      {
        label: "Back",
        from: "YYC",
        to: "BUD",
        duration: "18h 55m",
        via: [{ airport: "LHR", changeTo: "LTN" }, { airport: "VIE" }],
      },
      { label: "Direct", from: "BUD", to: "VIE", via: [] },
    ]);
    expect(view.legs.map((leg) => [leg.stopsLine, leg.warning, leg.verified])).toEqual([
      ["1 stop · KEF · self-transfer", true, true],
      ["2 stops · LHR⇢LTN, VIE · self-transfer", true, true],
      ["Direct", false, true],
    ]);
    expect(view.legs[1]?.via.map(({ label, warning }) => [label, warning])).toEqual([
      ["LHR⇢LTN", true],
      ["VIE", false],
    ]);
    expect(flightMapLegs(view)).toEqual([
      { airports: ["BUD", "KEF", "YYC"], ground: [], warnings: ["KEF"], emphasis: "strong" },
      {
        airports: ["YYC", "LHR", "LTN", "VIE", "BUD"],
        ground: [["LHR", "LTN"]],
        warnings: ["LHR", "LTN"],
        emphasis: "faint",
      },
      { airports: ["BUD", "VIE"], ground: [], warnings: [], emphasis: "faint" },
    ]);
    expect(view.selfTransfer).toBe(true);
    expect(view.longestMinutes).toBe(1590);
  });
});

describe("durationMinutes", () => {
  test("reads days, hours and minutes, and nothing else", () => {
    expect(durationMinutes("26h 30m")).toBe(1590);
    expect(durationMinutes("1d 2h")).toBe(1560);
    expect(durationMinutes("16 h")).toBe(960);
    expect(durationMinutes("about a day")).toBeUndefined();
  });
});

describe("longestSiblingFlightMinutes", () => {
  test("takes the longest leg across sibling Flights and ignores other nodes", () => {
    const flight = (duration: string) => ({
      typeName: "Flight",
      props: { legs: [{ label: "Out", from: "A", to: "B", duration }] },
    });
    expect(
      longestSiblingFlightMinutes([flight("16h 42m"), { typeName: "Text" }, flight("26h 30m")]),
    ).toBe(1590);
    expect(longestSiblingFlightMinutes([{ typeName: "Text" }])).toBeUndefined();
  });
});

describe("self-transfer chip", () => {
  const legs = [
    { label: "Out", from: "A", to: "B", via: [{ airport: "LHR", selfTransfer: true }] },
  ];
  test("is automatic unless an extra already says self-transfer", () => {
    expect(flightView(legs).selfTransfer).toBe(true);
    expect(
      flightView(legs, [{ kind: "extra", text: "Self-transfer at LHR", warning: true }])
        .selfTransfer,
    ).toBe(false);
    expect(
      flightView(legs, [{ kind: "extra", text: "Own self transfer", warning: true }]).selfTransfer,
    ).toBe(false);
    expect(flightView(legs, [{ kind: "extra", text: "Cabin bag extra" }]).selfTransfer).toBe(true);
  });
});

describe("stopLabelPlacements", () => {
  test("keeps a lone label centred and hangs one near either end inward", () => {
    expect(stopLabelPlacements(["PEK"], [50], 150)).toEqual([{ row: 0, align: "center" }]);
    expect(stopLabelPlacements(["PEK"], [4], 150)).toEqual([{ row: 0, align: "start" }]);
    expect(stopLabelPlacements(["PEK"], [97], 150)).toEqual([{ row: 0, align: "end" }]);
  });

  test("moves a label that would touch the one before it to a second row", () => {
    expect(
      stopLabelPlacements(["Helsinki", "Shanghai Pudong"], [33, 66], 150).map((p) => p.row),
    ).toEqual([0, 1]);
    expect(stopLabelPlacements(["SIN", "TPE"], [33, 66], 300).map((p) => p.row)).toEqual([0, 0]);
  });
});

describe("siblingFlightsMap", () => {
  const flight = (title: string, from: string, to: string) => ({
    typeName: "Flight",
    props: {
      title,
      legs: [
        { label: "Out", from, to, duration: "3h" },
        { label: "Return", from: to, to: from, duration: "3h" },
      ],
    },
  });

  test("tags each option's legs with its position when two Flights have a route", () => {
    const map = siblingFlightsMap([
      flight("Calafate", "EZE", "FTE"),
      { typeName: "Text" },
      flight("Bariloche", "EZE", "BRC"),
    ]);
    expect(map?.options).toEqual([{ title: "Calafate" }, { title: "Bariloche" }]);
    expect(map?.legs.map((leg) => [leg.option, leg.emphasis])).toEqual([
      [0, "strong"],
      [0, "faint"],
      [1, "strong"],
      [1, "faint"],
    ]);
  });

  test("leaves a single Flight, or Flights without airport codes, to their own maps", () => {
    expect(siblingFlightsMap([flight("Calafate", "EZE", "FTE")])).toBeUndefined();
    expect(
      siblingFlightsMap([flight("Calafate", "EZE", "FTE"), flight("Nowhere", "Here", "There")]),
    ).toBeUndefined();
  });
});

describe("splitWhen", () => {
  test("keeps the day short and moves clock times to their own line", () => {
    expect(splitWhen("4 Mar 2027 · 16:34–19:50")).toEqual({ date: "4 Mar", time: "16:34–19:50" });
    expect(splitWhen("Sat 4 Mar, 2027 16:34 - 19:50")).toEqual({
      date: "Sat 4 Mar",
      time: "16:34 - 19:50",
    });
  });

  test("moves the arrival day after an arrow to the time line", () => {
    expect(splitWhen("Sun 16 May → Mon 17 May 2027")).toEqual({
      date: "Sun 16 May",
      time: "→ Mon 17 May",
    });
    expect(splitWhen("Sun 16 May → Mon 17 May 2027").time).toBe("→ Mon 17 May");
  });

  test("counts an arrival on a later day as +1 instead of repeating its date", () => {
    expect(splitWhen("16 May 22:10 → Mon 17 May 06:05")).toEqual({
      date: "16 May",
      time: "22:10 → 06:05\u00a0+1",
    });
    expect(splitWhen("31 May 20:35 → 2 Jun 09:00").time).toBe("20:35 → 09:00\u00a0+2");
    expect(splitWhen("31 Dec 22:00 → 1 Jan 06:00").time).toBe("22:00 → 06:00\u00a0+1");
    expect(splitWhen("16 May 22:10 → 16 May 23:05").time).toBe("22:10 → 16 May 23:05");
    expect(splitWhen("16 May 22:10 → 30 May 06:05").time).toBe("22:10 → 30 May 06:05");
  });

  test("leaves a plain day, a bare year and a bare time alone", () => {
    expect(splitWhen("16 May")).toEqual({ date: "16 May", time: undefined });
    expect(splitWhen("March 2027")).toEqual({ date: "March 2027", time: undefined });
    expect(splitWhen("16:34–19:50")).toEqual({ date: "16:34–19:50", time: undefined });
    expect(splitWhen(undefined)).toEqual({ date: undefined, time: undefined });
  });

  test("a leg view carries the split", () => {
    const [leg] = flightView([
      { label: "Out", from: "A", to: "B", when: "4 Mar 2027 · 16:34–19:50" },
    ]).legs;
    expect([leg?.when, leg?.date, leg?.time]).toEqual([
      "4 Mar 2027 · 16:34–19:50",
      "4 Mar",
      "16:34–19:50",
    ]);
  });
});

describe("flightNumbers", () => {
  test("reads the flight numbers out of a carriers text and nothing else", () => {
    expect(flightNumbers("Austrian OS 51")).toBe("OS\u00a051");
    expect(flightNumbers("Wizz Air W6 2201, WestJet WS17")).toBe("W6\u00a02201, WS\u00a017");
    expect(flightNumbers("Wizz Air, WestJet")).toBeUndefined();
    expect(flightNumbers(undefined)).toBeUndefined();
    const [leg] = flightView([
      { label: "Out", from: "A", to: "B", carriers: "Austrian OS 51" },
    ]).legs;
    expect(leg?.flightNumbers).toBe("OS\u00a051");
  });
});

describe("flightPriceNote", () => {
  test("keeps a short note and drops one that would be cut off", () => {
    expect(flightPriceNote("€181 pp")).toBe("€181 pp");
    expect(flightPriceNote("445,040 Ft")).toBe("445,040 Ft");
    expect(flightPriceNote("Seller-confirmed total · personal item only")).toBeUndefined();
    expect(flightPriceNote("  ")).toBeUndefined();
    expect(flightPriceNote(undefined)).toBeUndefined();
  });
});

import { describe, expect, test } from "bun:test";
import { uiTextFallback } from "./fallback";
import { mapCamera, mapView, maxMapZoom } from "./map";
import { validateUiProgram } from "./program";

const options = { allowedMutationTools: [], writes: false, queries: false };

const parliament = { name: "Parliament", lat: 47.507, lon: 19.0457 };
const basilica = { name: "St Stephen's Basilica", lat: 47.5009, lon: 19.054, tone: "pick" };

describe("mapView", () => {
  test("numbers places in order and boxes them", () => {
    const view = mapView([parliament, { ...basilica, label: " 6 min walk " }], true);
    expect(
      view?.places.map(({ number, name, label, tone }) => [number, name, label, tone]),
    ).toEqual([
      [1, "Parliament", undefined, "normal"],
      [2, "St Stephen's Basilica", "6 min walk", "pick"],
    ]);
    expect(view?.bounds).toEqual({ south: 47.5009, west: 19.0457, north: 47.507, east: 19.054 });
    expect(view?.route).toBe(true);
  });

  test("leaves out places it cannot draw and keeps at most twelve", () => {
    const many = Array.from({ length: 14 }, (_, index) => ({
      name: `Stop ${index}`,
      lat: 47 + index / 100,
      lon: 19,
    }));
    const view = mapView([
      { name: "Nowhere", lat: 91, lon: 0 },
      { name: "  ", lat: 1, lon: 1 },
      { name: "Text", lat: "47.5", lon: 19 },
      ...many,
    ]);
    expect(view?.places).toHaveLength(12);
    expect(view?.places[0]?.name).toBe("Stop 0");
    expect(mapView([{ name: "Off", lat: 0, lon: 181 }])).toBeUndefined();
  });

  test("keeps only https place addresses and draws no route through one place", () => {
    const view = mapView([{ ...parliament, url: "javascript:alert(1)" }], true);
    expect(view?.places[0]?.url).toBeUndefined();
    expect(view?.route).toBe(false);
    expect(mapView([{ ...parliament, url: "https://parlament.hu" }])?.places[0]?.url).toBe(
      "https://parlament.hu",
    );
  });
});

describe("mapCamera", () => {
  test("centres on the places and zooms until they fill the padded frame", () => {
    const view = mapView([parliament, basilica])!;
    const camera = mapCamera(view.bounds, { width: 360, height: 220, padding: 32 });
    expect(camera.center.lat).toBeCloseTo(47.50395, 3);
    expect(camera.center.lon).toBeCloseTo(19.04985, 4);
    // The places span at most the 296 by 156 pixels inside the padding, and fill the height.
    const world = 512 * 2 ** camera.zoom;
    const mercatorY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    const height = (world * (mercatorY(47.507) - mercatorY(47.5009))) / (2 * Math.PI);
    expect((world * (19.054 - 19.0457)) / 360).toBeLessThanOrEqual(296);
    expect(height).toBeCloseTo(156, 3);
  });

  test("a wider spread zooms out and one place stops at street level", () => {
    const frame = { width: 360, height: 220, padding: 32 };
    const near = mapCamera(mapView([parliament, basilica])!.bounds, frame);
    const far = mapCamera(
      mapView([parliament, { name: "Vienna", lat: 48.2082, lon: 16.3738 }])!.bounds,
      frame,
    );
    expect(far.zoom).toBeLessThan(near.zoom - 4);
    expect(mapCamera(mapView([parliament])!.bounds, frame).zoom).toBe(maxMapZoom);
  });

  test("clamps poles and tiny frames to a drawable camera", () => {
    const camera = mapCamera(
      { south: -90, west: -180, north: 90, east: 180 },
      { width: 10, height: 10, padding: 20 },
    );
    expect(camera.zoom).toBe(1);
    expect(Number.isFinite(camera.center.lat)).toBe(true);
  });
});

describe("Map validation and fallback", () => {
  const map = (places: string, rest = "") =>
    `root = Stack([Map(${places}, "Dinner near Hotel Clark"${rest})])`;

  test("accepts literal places and reads as one line per place", () => {
    const program = validateUiProgram(
      map(
        '[{name: "Hotel Clark", lat: 47.4983, lon: 19.0408, tone: "pick"}, {name: "Kiosk", lat: 47.4952, lon: 19.0461, label: "4 min walk"}]',
        ", true",
      ),
      options,
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      ["Dinner near Hotel Clark", "1. Hotel Clark", "2. Kiosk (4 min walk)"].join("\n"),
    );
  });

  test("accepts negative coordinates", () => {
    const program = validateUiProgram(
      map('[{name: "Sydney Opera House", lat: -33.8568, lon: 151.2153}]'),
      options,
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toContain("1. Sydney Opera House");
  });

  test("rejects coordinates off the globe, text coordinates, missing ones and unknown tones", () => {
    const errors = (places: string) =>
      validateUiProgram(map(places), options)
        .diagnostics.filter((diagnostic) => diagnostic.severity === "error")
        .map((diagnostic) => diagnostic.message);
    expect(errors('[{name: "A", lat: 95, lon: 19}]').join()).toContain("lat 95");
    expect(errors('[{name: "A", lat: 47, lon: -190}]').join()).toContain("lon -190");
    expect(errors('[{name: "A", lat: "47.5", lon: 19}]').join()).toContain("not text");
    expect(errors('[{name: "A", lon: 19}]').join()).toContain("needs lat and lon");
    expect(errors('[{name: "A", lat: 47, lon: 19, tone: "best"}]').join()).toContain('"best"');
    expect(errors("[]").join()).toContain("at least one place");
    const thirteen = `[${Array.from({ length: 13 }, () => '{name: "A", lat: 1, lon: 1}').join(", ")}]`;
    expect(errors(thirteen).join()).toContain("at most 12 places");
  });

  test("drops a place url that is no literal https address and keeps the map", () => {
    const program = validateUiProgram(
      map('[{name: "A", lat: 47, lon: 19, url: "http://a.example"}]'),
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.source).not.toContain("http://a.example");
    expect(program.diagnostics).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("Map place 1 url was dropped") }),
    );
  });
});

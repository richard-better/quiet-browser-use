import { z } from "zod";

/** The most places one Map shows. More would crowd the markers on a phone. */
export const maxMapPlaces = 12;

export const mapPlaceTones = ["pick", "normal", "warning"] as const;
export type MapPlaceTone = (typeof mapPlaceTones)[number];

export const mapPlaceSchema = z.object({
  /** What the place is, such as "Hotel Clark". */
  name: z.string(),
  /** Latitude in degrees, copied from a tool result, never estimated. */
  lat: z.number(),
  /** Longitude in degrees, copied from a tool result, never estimated. */
  lon: z.number(),
  /** One short line, such as "4 min walk" or "Dinner 19:30". */
  label: z.string().optional(),
  /** pick for the recommended place, warning for one that misses what the owner wants. */
  tone: z.enum(mapPlaceTones).default("normal"),
  /** A literal https address of the place, such as its page. */
  url: z.string().optional(),
});

/** Why a coordinate pair cannot be drawn, or undefined when it can. */
export function mapCoordinateProblem(lat: number, lon: number): string | undefined {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90)
    return `lat ${lat} must be between -90 and 90.`;
  if (!Number.isFinite(lon) || lon < -180 || lon > 180)
    return `lon ${lon} must be between -180 and 180.`;
  return undefined;
}

export type MapPlaceView = {
  /** 1 for the first place: the number on its marker and in the list. */
  readonly number: number;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly label: string | undefined;
  readonly tone: MapPlaceTone;
  readonly url: string | undefined;
};

export type MapBounds = {
  readonly south: number;
  readonly west: number;
  readonly north: number;
  readonly east: number;
};

export type MapView = {
  /** In the model's order, numbered from 1. */
  readonly places: readonly MapPlaceView[];
  /** The box around every place. */
  readonly bounds: MapBounds;
  /** Whether a line joins the places in order, such as a walking day. */
  readonly route: boolean;
};

function httpsAddress(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The places a Map can draw, numbered in the model's order, and the box around them. A place
 * without a name or with coordinates off the globe is left out, so a renderer never guesses;
 * the validator reports those before a block is stored. Undefined when no place is left.
 */
export function mapView(
  places: readonly unknown[] | null | undefined,
  route?: boolean | null,
): MapView | undefined {
  const parsed = (places ?? []).flatMap((raw) => {
    const place = mapPlaceSchema.safeParse(raw).data;
    const name = place?.name.trim();
    if (!place || !name || mapCoordinateProblem(place.lat, place.lon)) return [];
    return [
      {
        name,
        lat: place.lat,
        lon: place.lon,
        label: place.label?.trim() || undefined,
        tone: place.tone,
        url: httpsAddress(place.url),
      },
    ];
  });
  const kept = parsed.slice(0, maxMapPlaces);
  if (kept.length === 0) return undefined;
  const lats = kept.map((place) => place.lat);
  const lons = kept.map((place) => place.lon);
  return {
    places: kept.map((place, index) => ({ ...place, number: index + 1 })),
    bounds: {
      south: Math.min(...lats),
      west: Math.min(...lons),
      north: Math.max(...lats),
      east: Math.max(...lons),
    },
    route: route === true && kept.length > 1,
  };
}

/** The pixel size of one Web Mercator tile at zoom 0, as MapLibre draws vector tiles. */
export const mapTileSize = 512;
/** The latitude where Web Mercator stops. */
const maxMercatorLat = 85.051_129;
/** How close a camera may come: a single place shows its streets. */
export const maxMapZoom = 15;
const minMapZoom = 1;

/** Web Mercator x and y in [0, 1] of a coordinate, y growing south. */
function project(lat: number, lon: number) {
  const clamped = Math.max(-maxMercatorLat, Math.min(maxMercatorLat, lat));
  const sin = Math.sin((clamped * Math.PI) / 180);
  return {
    x: (lon + 180) / 360,
    y: 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI),
  };
}

function unproject(x: number, y: number) {
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  return { lat, lon: x * 360 - 180 };
}

export type MapCamera = {
  readonly center: { readonly lat: number; readonly lon: number };
  /** MapLibre's zoom, for tiles of 512 pixels. */
  readonly zoom: number;
};

/**
 * The camera that shows every place inside a `width` by `height` frame, at least `padding`
 * pixels from each edge: centred on the box around them, as close as fits, never closer than
 * street level. A frame too small for its padding is treated as one pixel wide.
 */
export function mapCamera(
  bounds: MapBounds,
  frame: { width: number; height: number; padding: number },
): MapCamera {
  const southWest = project(bounds.south, bounds.west);
  const northEast = project(bounds.north, bounds.east);
  const span = { x: northEast.x - southWest.x, y: southWest.y - northEast.y };
  const room = {
    x: Math.max(1, frame.width - 2 * frame.padding),
    y: Math.max(1, frame.height - 2 * frame.padding),
  };
  const fits = [span.x > 0 ? room.x / (span.x * mapTileSize) : Infinity];
  fits.push(span.y > 0 ? room.y / (span.y * mapTileSize) : Infinity);
  const scale = Math.min(...fits);
  const zoom = Number.isFinite(scale) ? Math.log2(scale) : maxMapZoom;
  return {
    center: unproject((southWest.x + northEast.x) / 2, (southWest.y + northEast.y) / 2),
    zoom: Math.max(minMapZoom, Math.min(maxMapZoom, zoom)),
  };
}

/** "1. Hotel Clark (4 min walk)": one line per place, for the list and the text fallback. */
export function mapPlaceLine(place: MapPlaceView): string {
  return `${place.number}. ${place.name}${place.label ? ` (${place.label})` : ""}`;
}

/** The plain-text lines of a Map: its title, then one line per place. */
export function mapLines(view: MapView, title: string | undefined): string[] {
  return [...(title ? [title] : []), ...view.places.map(mapPlaceLine)];
}

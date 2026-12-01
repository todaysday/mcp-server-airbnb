import fetch from "node-fetch";

export type GeocodeBounds = {
  ne_lat: string;
  ne_lng: string;
  sw_lat: string;
  sw_lng: string;
  displayName: string;
};

type Logger = (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
type JsonFetcher = (url: string, headers: Record<string, string>) => Promise<unknown>;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Reserve actual starts serially, so delayed timers cannot release a burst. */
export class NominatimThrottle {
  private tail: Promise<void> = Promise.resolve();
  private lastStart = -Infinity;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly pause: (ms: number) => Promise<void> = sleep,
  ) {}

  async run<T>(request: () => Promise<T>): Promise<T> {
    let response: Promise<T> | undefined;
    const start = this.tail.then(async () => {
      const wait = this.lastStart + 1100 - this.now();
      if (wait > 0) await this.pause(wait);
      this.lastStart = this.now();
      // Start the request in this queue slot, but do not hold the queue while
      // its response/body is in flight. Attach a handler immediately.
      response = request();
      void response.catch(() => undefined);
    });
    this.tail = start.catch(() => undefined);
    await start;
    return response!;
  }
}

// One shared throttle for every production geocoder instance in this process.
const nominatimThrottle = new NominatimThrottle();

async function fetchGeocodeJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, { headers, signal: controller.signal, size: 1024 * 1024 });
    if (!response.ok) throw new Error(`Geocoder returned HTTP ${response.status}`);
    // Keep the deadline active through body consumption, not only headers.
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Preserve provider relevance order while excluding street/house/POI hits. */
export function pickBestPhotonFeature(features: unknown): any | null {
  if (!Array.isArray(features) || !features.length) return null;
  const usable = features.filter(feature => feature && typeof feature === "object");
  return usable.find(feature => {
    const type = feature.properties?.type;
    return typeof type === "string" && !["house", "street", "other"].includes(type);
  }) ?? usable[0] ?? null;
}

function validExtent(value: unknown): value is [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(n => typeof n === "number" && Number.isFinite(n))) return false;
  const [west, north, east, south] = value;
  return west >= -180 && east <= 180 && west <= east && south >= -90 && north <= 90 && south <= north;
}

function paddedBounds(extent: [number, number, number, number], displayName: string): GeocodeBounds {
  const [west, north, east, south] = extent;
  const latPadding = Math.max((north - south) * 0.25, 0.1);
  const lngPadding = Math.max((east - west) * 0.25, 0.1);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max).toFixed(7);
  return {
    sw_lat: clamp(south - latPadding, -90, 90),
    ne_lat: clamp(north + latPadding, -90, 90),
    sw_lng: clamp(west - lngPadding, -180, 180),
    ne_lng: clamp(east + lngPadding, -180, 180),
    displayName,
  };
}

type GeocoderOptions = {
  version: string;
  log?: Logger;
  fetchJson?: JsonFetcher;
  now?: () => number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  throttle?: NominatimThrottle;
};

/**
 * Gerin's Photon/Nominatim lookup, with relevance-order selection (gilby125),
 * bounded geocode caching and Nominatim pacing (elSam22). Price/availability
 * responses are never cached here.
 */
export function createGeocoder(options: GeocoderOptions): (location: string) => Promise<GeocodeBounds | null> {
  const log = options.log ?? (() => undefined);
  const fetchJson = options.fetchJson ?? fetchGeocodeJson;
  const now = options.now ?? Date.now;
  const throttle = options.throttle ?? nominatimThrottle;
  const ttl = options.cacheTtlMs ?? 24 * 60 * 60 * 1000;
  const maxEntries = options.cacheMaxEntries ?? 500;
  if (!Number.isFinite(ttl) || ttl < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error("Geocode cache requires a non-negative TTL and positive integer capacity");
  }
  const cache = new Map<string, { value: GeocodeBounds; expires: number }>();
  const pending = new Map<string, Promise<GeocodeBounds | null>>();
  const headers = {
    "User-Agent": `mcp-server-airbnb/${options.version} (+https://github.com/todaysday/mcp-server-airbnb)`,
    "Accept": "application/json",
  };

  async function lookup(location: string): Promise<GeocodeBounds | null> {
    let extent: [number, number, number, number] | undefined;
    let displayName = location;
    try {
      log("info", "Geocoding location via Photon", { location });
      const data = await fetchJson(`https://photon.komoot.io/api/?q=${encodeURIComponent(location)}&limit=5`, headers) as any;
      const feature = pickBestPhotonFeature(data?.features);
      if (validExtent(feature?.properties?.extent)) extent = feature.properties.extent;
      if (typeof feature?.properties?.name === "string" && feature.properties.name) displayName = feature.properties.name;
      log("info", "Photon selected feature", { location, type: feature?.properties?.type, name: displayName, hasExtent: !!extent });
    } catch (error) {
      log("warn", "Photon geocoding failed", { location, error: error instanceof Error ? error.message : String(error) });
    }

    if (!extent) {
      try {
        log("info", "Falling back to Nominatim for geocoding", { location });
        const data = await throttle.run(() => fetchJson(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(location)}&format=json&limit=1`, headers));
        const result = Array.isArray(data) ? data[0] : undefined;
        const box = result?.boundingbox;
        if (Array.isArray(box) && box.length === 4 && box.every(value =>
          (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))))) {
          const candidate = [Number(box[2]), Number(box[1]), Number(box[3]), Number(box[0])];
          if (validExtent(candidate)) {
            extent = candidate;
            displayName = typeof result.display_name === "string" && result.display_name ? result.display_name.split(",")[0] : location;
          }
        }
      } catch (error) {
        log("warn", "Nominatim fallback failed", { location, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (!extent) {
      log("warn", "No valid bounding box from either geocoder", { location });
      return null;
    }
    const coords = paddedBounds(extent, displayName);
    log("info", "Geocoded successfully (with 25% padding)", { location, coords });
    return coords;
  }

  return async location => {
    const query = location.trim();
    const key = query.toLowerCase();
    if (!key) return null;
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return { ...hit.value };
    if (hit) cache.delete(key);
    let task = pending.get(key);
    if (!task) {
      task = lookup(query).then(value => {
        if (value && ttl > 0) {
          cache.set(key, { value, expires: now() + ttl });
          while (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
        }
        return value;
      }).finally(() => pending.delete(key));
      pending.set(key, task);
    }
    const value = await task;
    return value ? { ...value } : null;
  };
}

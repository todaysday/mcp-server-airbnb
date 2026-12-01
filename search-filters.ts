import { AMENITIES } from "./amenities.js";

// Additional public search filters adapted from sansomsocute/mcp-server-airbnb.
export const HOST_LANGUAGES = [
  "af", "ar", "bg", "ca", "cs", "da", "de", "el", "en", "es", "eu", "fa", "fi", "fil",
  "fr", "gl", "he", "hi", "hr", "hu", "id", "it", "ja", "km", "ko", "lo", "ms", "nl",
  "no", "pa", "pl", "pt", "ro", "ru", "sgn", "sk", "sv", "sw", "te", "th", "tl", "tr",
  "uk", "vi", "zh",
] as const;

const FLAG_PARAMETERS = {
  privateBathroom: ["bathroom_privacy[]", "ENSUITE"],
  instantBook: ["ib", "true"],
  guestFavorite: ["guest_favorite", "true"],
  luxe: ["tier_ids[]", "2"],
  superhost: ["superhost", "true"],
} as const;

export const EXTRA_SEARCH_FILTER_PROPERTIES = {
  privateBathroom: { type: "boolean", description: "Request a private ensuite bathroom. Check the listing's bathroom details." },
  instantBook: { type: "boolean", description: "Request listings with Instant Book. Availability and eligibility are checked by Airbnb." },
  guestFavorite: { type: "boolean", description: "Request Airbnb's Guest Favorite category." },
  luxe: { type: "boolean", description: "Request Airbnb Luxe listings." },
  superhost: { type: "boolean", description: "Request listings hosted by a Superhost." },
  hostLanguages: {
    type: "array",
    items: { type: "string", enum: [...HOST_LANGUAGES] },
    description: "Host language codes, e.g. ['en', 'es']. Passed to Airbnb's host-language filter; duplicates are ignored.",
  },
};

export const BOUNDING_BOX_PROPERTIES = {
  ne_lat: { type: "number", minimum: -90, maximum: 90, description: "North latitude of an explicit search box. Supply all four ne_lat, ne_lng, sw_lat, sw_lng coordinates to skip geocoding." },
  ne_lng: { type: "number", minimum: -180, maximum: 180, description: "East longitude of an explicit search box. May be less than sw_lng when crossing the antimeridian." },
  sw_lat: { type: "number", minimum: -90, maximum: 90, description: "South latitude of an explicit search box. Must be no greater than ne_lat." },
  sw_lng: { type: "number", minimum: -180, maximum: 180, description: "West longitude of an explicit search box. Supply all four coordinates." },
};

/** Explicit bounds are used as supplied, without geocoder padding. */
export function getExplicitBounds(params: Record<string, unknown>): {
  ne_lat: string; ne_lng: string; sw_lat: string; sw_lng: string;
} | null {
  const names = ["ne_lat", "ne_lng", "sw_lat", "sw_lng"] as const;
  if (names.every(name => params[name] === undefined)) return null;
  if (names.some(name => params[name] === undefined)) throw new Error("Explicit bounds require all four ne_lat, ne_lng, sw_lat, sw_lng coordinates");
  for (const name of names) {
    const value = params[name];
    const limit = name.endsWith("lat") ? 90 : 180;
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit) throw new Error(`${name} must be a finite number between -${limit} and ${limit}`);
  }
  if ((params.ne_lat as number) < (params.sw_lat as number)) throw new Error("ne_lat must be greater than or equal to sw_lat");
  return { ne_lat: String(params.ne_lat), ne_lng: String(params.ne_lng), sw_lat: String(params.sw_lat), sw_lng: String(params.sw_lng) };
}

function optionalText(params: Record<string, unknown>, name: string, maxLength: number) {
  const value = params[name];
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim() || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${name} must be a non-empty string of at most ${maxLength} characters without control characters`);
  }
}

/**
 * Validate common search arguments before any network activity. Existing date,
 * pagination, rating and partial-stay validators still validate their own options.
 * This deliberately does not rebuild the input: every Gerin option is preserved.
 */
export function validateSearchBase(params: unknown): asserts params is Record<string, any> {
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Search arguments must be an object");
  const values = params as Record<string, unknown>;
  if (values.location === undefined) throw new Error("location is required and must be a non-empty string");
  optionalText(values, "location", 200);
  optionalText(values, "placeId", 512);
  optionalText(values, "cursor", 8192);

  for (const [name, minimum] of [["adults", 1], ["children", 0], ["infants", 0], ["pets", 0]] as const) {
    const value = values[name];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)) {
      throw new Error(`${name} must be a safe integer greater than or equal to ${minimum}`);
    }
  }
  for (const name of ["minPrice", "maxPrice"] as const) {
    const value = values[name];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${name} must be a finite non-negative number no greater than Number.MAX_SAFE_INTEGER`);
    }
  }
  if (typeof values.minPrice === "number" && typeof values.maxPrice === "number" && values.minPrice > values.maxPrice) {
    throw new Error("minPrice must not be greater than maxPrice");
  }
  for (const name of [...Object.keys(FLAG_PARAMETERS), "ignoreRobotsText", "compact", "discoverPartialStays"]) {
    if (values[name] !== undefined && typeof values[name] !== "boolean") throw new Error(`${name} must be a boolean`);
  }
  if (values.hostLanguages !== undefined && (!Array.isArray(values.hostLanguages) || values.hostLanguages.some(code =>
    typeof code !== "string" || !(HOST_LANGUAGES as readonly string[]).includes(code)))) {
    throw new Error(`hostLanguages must be an array of supported language codes: ${HOST_LANGUAGES.join(", ")}`);
  }
  validateAmenityNames(values.amenities);
  getExplicitBounds(values);
}

function validateAmenityNames(names: unknown): asserts names is string[] | undefined {
  if (names !== undefined && (!Array.isArray(names) || names.some(name => typeof name !== "string" || !Object.prototype.hasOwnProperty.call(AMENITIES, name)))) {
    throw new Error(`amenities must be an array of supported names: ${Object.keys(AMENITIES).join(", ")}`);
  }
}

function appendUnique(url: URL, key: string, value: string) {
  if (!url.searchParams.getAll(key).includes(value)) url.searchParams.append(key, value);
}

/** Apply additional filters after validateSearchBase; false means no restriction. */
export function applyExtraSearchFilters(url: URL, params: Record<string, any>): void {
  for (const [name, [key, value]] of Object.entries(FLAG_PARAMETERS)) {
    if (params[name] === true) appendUnique(url, key, value);
  }
  for (const code of new Set<string>(params.hostLanguages ?? [])) appendUnique(url, "host_languages[]", code);
}

/** Apply the catalog's query metadata, including waterfront's knowledge-graph tag. */
export function applyAmenityFilters(url: URL, names?: string[]): void {
  validateAmenityNames(names);
  for (const name of new Set(names ?? [])) {
    const filter = AMENITIES[name];
    appendUnique(url, filter.queryParameter ?? "amenities[]", filter.id);
  }
}

export type AmenityMatch = {
  requested: string[];
  relaxed: string[];
  notReportedRelaxed: string[];
  status: "reported" | "not_reported" | "invalid";
  note: string;
};

/**
 * Airbnb sometimes drops selected amenity filters on individual result rows.
 * This reports that signal without treating its absence as verified amenities.
 */
export function describeAmenityMatch(raw: any, names?: string[]): AmenityMatch | undefined {
  validateAmenityNames(names);
  const requested = [...new Set(names ?? [])];
  if (!requested.length) return undefined;
  const signal = raw?.listingParamOverrides?.relaxedAmenityIds;
  const validId = (id: unknown) => (typeof id === "string" && /^\d+$/.test(id)) || (typeof id === "number" && Number.isSafeInteger(id) && id >= 0);
  const status = signal === undefined || signal === null ? "not_reported"
    : Array.isArray(signal) && signal.every(validId) ? "reported" : "invalid";
  // Retain valid reported IDs even when another entry is malformed.
  const ids = new Set((Array.isArray(signal) ? signal.filter(validId) : []).map(String));
  const relaxed = requested.filter(name => (AMENITIES[name].queryParameter ?? "amenities[]") === "amenities[]" && ids.has(AMENITIES[name].id));
  return {
    requested,
    relaxed,
    notReportedRelaxed: requested.filter(name => !relaxed.includes(name)),
    status,
    note: "Airbnb may relax selected filters for individual results. notReportedRelaxed means no relaxation was reported for those filters; it does not verify the listing's amenities. Check listing details, including waterfront and accessibility requirements.",
  };
}

// Extraction helpers adapted from travisw84/mcp-server-airbnb (MIT), d0fcd0d.
/**
 * Decode a `demandStayListing.id` — base64 of `"DemandStayListing:<numeric id>"`.
 *
 * The decode cannot be trusted on its own. `Buffer.from(x, "base64")` does not throw on
 * invalid input; it silently skips characters outside the alphabet and decodes whatever
 * remains. So `"Q29ycnVwdDox-MjM0NQ=="` — malformed, because of the hyphen — still decodes
 * cleanly to `"Corrupt:12345"`, and a naive `split(":")[1]` hands back the plausible-looking
 * id `12345` for a listing that does not exist. A try/catch cannot help, because nothing
 * throws.
 *
 * The guard is therefore on the decoded VALUE, not on the encoding: it must be exactly the
 * entity we expect. Returns undefined otherwise, so the caller omits the id rather than
 * publishing a fabricated one — and, per partial-output, keeps every other field.
 */
export function decodeListingId(encoded: unknown): string | undefined {
  if (typeof encoded !== "string" || encoded.length === 0) return undefined;
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const match = /^DemandStayListing:(\d+)$/.exec(decoded);
  return match ? match[1] : undefined;
}

/**
 * Pull the price breakdown out of a search result while it still has structure.
 *
 * `explanationData.priceDetails` is an array of line GROUPS, each holding typed
 * items — `DefaultExplanationLineItem` for the nightly subtotal,
 * `DiscountedExplanationLineItem` for a reduction, `HighlightExplanationLineItem`
 * for the post-discount summary. `flattenArraysInObject` joins the whole tree into
 * one string, which loses the grouping, the types, and the sign of a discount:
 *
 *   "3 nights x $890.67: $2,672.00, Special offer: -$52.50, ..."
 *
 * It also drops `accessibilityLabel`, which is the only place Airbnb states whether
 * a total excludes tax ("$2,522.00 total before taxes"). That label appears only on
 * highlight items, so it is present only when a listing has an active discount —
 * surfaced opportunistically here rather than promised, because it genuinely is not
 * available for every listing.
 *
 * MUST be called before `cleanObject`, which strips the `__typename` this reads.
 * Returns null when there is nothing structured to report.
 */
export function extractPriceBreakdown(raw: any): any | null {
  const groups = raw?.structuredDisplayPrice?.explanationData?.priceDetails;
  if (!Array.isArray(groups) || groups.length === 0) return null;

  const TYPES: Record<string, string> = {
    DiscountedExplanationLineItem: "discount",
    HighlightExplanationLineItem: "total",
  };

  const lineItems: any[] = [];
  let note: string | undefined;

  for (const group of groups) {
    const items = Array.isArray(group?.items) ? group.items : [];
    for (const item of items) {
      if (!item?.description && !item?.priceString) continue;
      const type = TYPES[item?.__typename];
      lineItems.push({
        description: item.description,
        price: item.priceString,
        ...(type ? { type } : {}),
      });
      // e.g. "$2,522.00 total before taxes"
      if (typeof item.accessibilityLabel === "string" && /before taxes/i.test(item.accessibilityLabel)) {
        note = item.accessibilityLabel;
      }
    }
  }

  if (lineItems.length === 0) return null;
  return { lineItems, ...(note ? { note } : {}) };
}

/**
 * Flatten one Airbnb search result into a shallow object.
 *
 * The payload Airbnb ships is shaped for a React tree, not for a reader. A single
 * result spends most of its bytes on structure rather than information:
 *
 *   - `demandStayListing.id` is base64 of "DemandStayListing:<id>", so it restates
 *     the id we already extract
 *   - the listing name arrives at
 *     `demandStayListing.description.name.localizedStringWithTranslationPreference`,
 *     which costs more in key names than the name itself
 *   - `explanationData.title` is the constant string "Price details", repeated once
 *     per result
 *   - `mapSecondaryLine` and `secondaryLine` are usually empty strings
 *
 * None of that survives contact with a consumer, and for an MCP server the consumer
 * is a context window. Returns only keys that have a value, so absent fields cost
 * nothing rather than serializing as null.
 */
export function compactSearchResult(raw: any, baseUrl: string, priceBreakdown?: any): any {
  if (!raw || typeof raw !== "object") return raw;

  const listing = raw.demandStayListing ?? {};
  const id = decodeListingId(listing.id);

  const coordinate = listing.location?.coordinate ?? {};
  const price = raw.structuredDisplayPrice ?? {};

  // priceDetails arrives with a trailing ", " from the array flattening upstream.
  const priceDetails =
    typeof price.explanationData?.priceDetails === "string"
      ? price.explanationData.priceDetails.replace(/,\s*$/, "")
      : undefined;

  const out: Record<string, any> = {
    id,
    url: id ? `${baseUrl}/rooms/${id}` : undefined,
    name: listing.description?.name?.localizedStringWithTranslationPreference,
    layout: raw.structuredContent?.primaryLine,
    badges: raw.badges,
    badgeType: raw.badgeType,
    rating: raw.avgRatingA11yLabel,
    price: price.primaryLine?.accessibilityLabel,
    priceDetails,
    latitude: coordinate.latitude,
    longitude: coordinate.longitude,
  };

  for (const key of Object.keys(out)) {
    const v = out[key];
    if (v === undefined || v === null || v === "") delete out[key];
  }

  // The structured breakdown supersedes the flattened priceDetails string when
  // one is available, so compact mode gains fidelity rather than trading it away.
  if (priceBreakdown) {
    delete out.priceDetails;
    out.priceBreakdown = priceBreakdown;
  }
  return out;
}

export function cleanObject(obj: any) {
  Object.keys(obj).forEach(key => {
    if (obj[key] == null || key === "__typename") {
      delete obj[key];
    } else if (typeof obj[key] === "object") {
      cleanObject(obj[key]);
    }
  });
}

export function diagnoseJsonPath(data: any, path: string[]): string {
  let current = data;
  for (const key of path) {
    if (current == null || typeof current !== 'object') {
      return `Path broken at '${key}': parent is ${current === null ? 'null' : typeof current}`;
    }
    if (!(key in current)) {
      const available = Object.keys(current).slice(0, 10).join(', ');
      return `Key '${key}' not found. Available keys: [${available}]`;
    }
    current = current[key];
  }
  return 'Path valid';
}

export function pickBySchema(obj: any, schema: any): any {
  if (typeof obj !== 'object' || obj === null) return obj;
  
  // If the object is an array, process each item
  if (Array.isArray(obj)) {
    return obj.map(item => pickBySchema(item, schema));
  }
  
  const result: Record<string, any> = {};
  for (const key in schema) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const rule = schema[key];
      // If the rule is true, copy the value as-is
      if (rule === true) {
        result[key] = obj[key];
      }
      // If the rule is an object, apply the schema recursively
      else if (typeof rule === 'object' && rule !== null) {
        result[key] = pickBySchema(obj[key], rule);
      }
    }
  }
  return result;
}

/**
 * Projection for search-result badges through the flatten pipeline.
 *
 * Only `text` goes through pickBySchema → flattenArraysInObject so the flattened
 * badges string stays byte-identical to pre-fix output (e.g. "Guest favorite").
 * The machine-readable type is attached separately via extractBadgeType — same
 * pattern as priceBreakdown: structured data rides alongside the flatten result,
 * never inside it.
 */
export const searchBadgeSchema: Record<string, any> = {
  text: true,
};

/**
 * Pull the machine-readable badge type off a raw search result before flatten
 * collapses the badge object into a string.
 *
 * Airbnb assigns one badge per card. Guest favorite often wins the displayed
 * `text`, while `loggingContext.badgeType` still carries SUPERHOST /
 * TOP_X_GUEST_FAVORITE / etc. Call before or after cleanObject (badgeType is not
 * stripped). Returns null when no type is present.
 */
export function extractBadgeType(raw: any): string | null {
  const badges = raw?.badges;
  if (!Array.isArray(badges)) return null;
  for (const badge of badges) {
    const t = badge?.loggingContext?.badgeType;
    if (typeof t === "string" && t.trim()) return t;
  }
  return null;
}

export function flattenArraysInObject(input: any, inArray: boolean = false): any {
  if (Array.isArray(input)) {
    // Process each item in the array with inArray=true so that any object
    // inside the array is flattened to a string.
    const flatItems = input.map(item => flattenArraysInObject(item, true));
    return flatItems.join(', ');
  } else if (typeof input === 'object' && input !== null) {
    if (inArray) {
      // When inside an array, ignore the keys and flatten the object's values.
      const values = Object.values(input).map(value => flattenArraysInObject(value, true));
      return values.join(': ');
    } else {
      // When not in an array, process each property recursively.
      const result: Record<string, any> = {};
      for (const key in input) {
        if (Object.prototype.hasOwnProperty.call(input, key)) {
          result[key] = flattenArraysInObject(input[key], false);
        }
      }
      return result;
    }
  } else {
    // For primitives, simply return the value.
    return input;
  }
}

/**
 * Airbnb moved several PDP sections to client-side rendering. Their section-tree
 * entries still report sectionContentStatus COMPLETE while carrying nothing but
 * `__typename`, so the real content is recovered from a sibling branch of the
 * payload: `niobeClientData[i][1].data.node.pdpPresentation`.
 *
 * When `listingId` is provided, entry nodes with a base64 `id` field are checked to
 * match the requested listing ID. Nodes without an `id` field are accepted as a
 * fallback only when no ID-bearing entry matched, maintaining backward compatibility.
 *
 * Returns null when no matching branch is present.
 */
export function findListingNode(clientData: any, listingId?: string, field?: string): any | null {
  const entries = clientData?.niobeClientData;
  if (!Array.isArray(entries)) return null;
  let idLessFallback: any = null;
  for (const entry of entries) {
    const node = entry?.[1]?.data?.node;
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    if (field && (!node[field] || typeof node[field] !== "object" || Array.isArray(node[field]))) continue;
    if (!listingId) return node;
    if (node.id != null && node.id !== "") {
      if (listingIdValue(node.id) === String(listingId)) return node;
    } else if (!idLessFallback) idLessFallback = node;
  }
  return idLessFallback;
}

/** Accept the numeric and GraphQL forms, but never another GraphQL entity type. */
function listingIdValue(value: unknown): string | undefined {
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return decodeListingId(value);
}

export function findPdpPresentation(clientData: any, listingId?: string): any | null {
  return findListingNode(clientData, listingId, "pdpPresentation")?.pdpPresentation ?? null;
}

/** Select section-tree data with the same explicit-ID-first rule as PDP nodes. */
export function findListingSectionData(clientData: any, listingId?: string, accept: (sections: any) => boolean = () => true): any | null {
  const entries = clientData?.niobeClientData;
  if (!Array.isArray(entries)) return null;
  let idLessFallback: any = null;
  for (const entry of entries) {
    const data = entry?.[1]?.data;
    const page = data?.presentation?.stayProductDetailPage;
    const sections = page?.sections;
    if (!sections || typeof sections !== "object" || Array.isArray(sections)) continue;
    if (!accept(sections)) continue;
    if (!listingId) return sections;
    const id = sections.metadata?.listingId ?? page.listingId ?? data?.node?.id;
    if (id != null && id !== "") {
      if (listingIdValue(id) === String(listingId)) return sections;
    } else if (!idLessFallback) idLessFallback = sections;
  }
  return idLessFallback;
}

/**
 * Airbnb also stubs LOCATION_DEFAULT under the same client-side-rendering move that
 * hits AMENITIES_DEFAULT and HIGHLIGHTS_DEFAULT — sectionContentStatus COMPLETE, but
 * the section carries no coordinates. Unlike those two, LOCATION_DEFAULT's recovery
 * source is not `pdpPresentation` — it's a sibling branch of the same node:
 *
 *   niobeClientData[i][1].data.node.location
 *
 * Mirrors findPdpPresentation exactly (same loop, same "don't hardcode the index"
 * reasoning), just pointed at a different field of the same node.
 */
export function findNodeLocation(clientData: any, listingId?: string): any | null {
  return findListingNode(clientData, listingId, "location")?.location ?? null;
}

/**
 * Pull {lat, lng} off a `location` node. Both coordinates must be present and
 * numeric — a lone lat or lng is not a usable location, and emitting a half-formed
 * pair would let a caller mistake it for a real one. Returns null rather than
 * fabricating a value when the branch is stubbed, empty, or absent.
 */
export function extractLocationCoordinate(location: any): { lat: number; lng: number } | null {
  const lat = location?.coordinate?.latitude;
  const lng = location?.coordinate?.longitude;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * Apply the recovered coordinate to LOCATION_DEFAULT, following the same
 * replace-the-stub / add-if-absent shape as the fromPdp recovery in
 * handleAirbnbListingDetails. A section that already carries valid lat/lng passes
 * through untouched — present-and-valid values always win over recovery. When
 * `coordinate` is null (recovery found nothing either), the sections are returned
 * unchanged rather than stripped or fabricated.
 */
export function recoverLocationSection(sections: any[], coordinate: { lat: number; lng: number } | null): any[] {
  if (!coordinate) return sections;

  const hasCoords = (section: any) =>
    Number.isFinite(section?.lat) && Number.isFinite(section?.lng);

  let found = false;
  const result = sections.map((section: any) => {
    if (section?.id !== "LOCATION_DEFAULT") return section;
    found = true;
    if (hasCoords(section)) return section;
    return { ...section, ...coordinate };
  });

  if (!found) {
    result.push({ id: "LOCATION_DEFAULT", ...coordinate });
  }
  return result;
}

/**
 * Amenity groups, preserving each item's `available` flag.
 *
 * The flag is the whole point: Airbnb renders unavailable amenities struck through,
 * and a listing that advertises air conditioning in its description while carrying
 * `available: false` on the amenity is the exact case a reader needs to catch.
 * Grouping by availability makes that impossible to skim past, where a flat list of
 * titles would quietly assert the opposite of the truth.
 */
export function extractAmenities(pdp: any): any | null {
  const groups = pdp?.amenities?.seeAllAmenitiesGroups;
  if (!Array.isArray(groups) || groups.length === 0) return null;

  const label = (a: any, markUnavailable: boolean) => {
    const title = a?.title;
    if (!title) return null;
    // Airbnb has shipped this as both a plain string and a { text } object.
    const sub = typeof a?.subtitle === "string" ? a.subtitle : a?.subtitle?.text;
    const base = sub ? `${title} (${sub})` : title;
    return markUnavailable && a?.available === false ? `${base} — unavailable` : base;
  };

  const mapped = groups
    .map((group: any) => {
      const items = Array.isArray(group?.amenities) ? group.amenities : [];
      // Airbnb files struck-through amenities under a group of their own ("Not
      // included"), where the category name already carries the meaning and marking
      // each item would just repeat it. A group holding both is the case that needs
      // help: the name cannot speak for every item, so the unavailable ones say it
      // themselves rather than reading as amenities the listing offers.
      const mixed =
        items.some((a: any) => a?.available === false) &&
        items.some((a: any) => a?.available !== false);
      const amenities = items.map((a: any) => label(a, mixed)).filter(Boolean);
      return amenities.length ? { title: group?.title, amenities } : null;
    })
    .filter(Boolean);

  if (!mapped.length) return null;

  return {
    ...(pdp?.amenities?.title ? { title: pdp.amenities.title } : {}),
    seeAllAmenitiesGroups: mapped,
  };
}

/**
 * Turn `[{ title: "Bathroom", amenities: [...] }, ...]` into `{ Bathroom: [...], ... }`.
 *
 * The category is the useful part of an amenity list, and as an array element its title
 * survives only as a prefix inside one long joined string — a consumer that wants the
 * bathroom amenities has to parse them back out, and cannot tell a category boundary
 * from a comma inside a category. As an object key it is addressable directly, and
 * flattenArraysInObject leaves top-level keys alone, so each category flattens to its
 * own string. Airbnb's own "Not included" group lands here like any other category.
 *
 * Applied to both the section tree and the recovered pdpPresentation content so the two
 * paths cannot disagree about the shape. Untitled groups fall back to "Other" rather
 * than being dropped, and duplicate titles merge instead of overwriting.
 */
export function keyAmenityGroups(section: any): any {
  if (section === null || typeof section !== "object" || Array.isArray(section)) return section;

  const groups = section.seeAllAmenitiesGroups;
  if (!Array.isArray(groups)) return section;

  const keyed: Record<string, any[]> = {};
  for (const group of groups) {
    const items = Array.isArray(group?.amenities) ? group.amenities : [];
    if (!items.length) continue;
    const key = group?.title || "Other";
    keyed[key] = keyed[key] ? keyed[key].concat(items) : items;
  }

  return { ...section, seeAllAmenitiesGroups: keyed };
}

// Normalize a localized field to its string across all known shapes:
// plain string | { localizedContent } | { text }
export function localizedString(v: any): string | undefined {
  const s = typeof v === "string" ? v
    : v?.localizedStringWithTranslationPreference ?? v?.localizedString ?? v?.localizedContent ?? v?.text;
  // Anything non-string would stringify to "[object Object]" downstream; an empty
  // string must read as missing so the legacy key below still gets its turn.
  if (typeof s === "string" && s.trim() !== "") return s;
  return v?.content && v.content !== v ? localizedString(v.content) : undefined;
}

/**
 * `mediaTour`, `sleepingArrangements`, and `bathroomsTour` are three sibling keys
 * under `pdpPresentation` that all share the same `MediaTour` shape - a photo tour
 * with one stop per room/space:
 *
 *   MediaTour     = { name, stops: [MediaTourStop] }
 *   MediaTourStop = { name, items: [{ image: { caption, imageId, uri, ... } }], description }
 *
 * The primary use case is a capacity check: a listing can claim N bedrooms while
 * one "bedroom" stop is really a den, distinguishable only by which amenities its
 * description lists relative to its peers (e.g. missing "Clothing storage" /
 * "Hangers" / "Essentials" / "Room-darkening shades"). So the per-room amenity list
 * is the primary payload here, not the images.
 *
 * Raw image data (uri, imageId, assetMetadata, tags) is deliberately never
 * emitted - a photo tour holds dozens of images, and dumping their internals would
 * undo this fork's whole reason for existing (staying far below stock token cost).
 * Only stop name, deduped non-empty host captions, and the per-room amenity texts
 * are surfaced.
 *
 * Partial-output tolerant throughout: any of `stops`, `items`, `caption`, or
 * `description` may be missing, null, or malformed. A malformed individual stop or
 * item is skipped rather than aborting the whole tour. Returns null - never throws,
 * never emits an empty shell - when there is nothing worth reporting.
 */
export function extractMediaTour(tour: any): any | null {
  if (!tour || typeof tour !== "object") return null;
  const rawStops = Array.isArray(tour.stops) ? tour.stops : [];

  const stops = rawStops
    .map((stop: any) => {
      if (!stop || typeof stop !== "object") return null;

      const out: Record<string, any> = {};
      if (typeof stop.name === "string" && stop.name.trim()) out.name = stop.name;

      const items = Array.isArray(stop.items) ? stop.items : [];
      const seen = new Set<string>();
      const captions: string[] = [];
      for (const item of items) {
        const user = item?.image?.caption?.user;
        const text = user?.localizedStringWithTranslationPreference ?? user?.localizedString;
        if (typeof text !== "string") continue;
        const trimmed = text.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        captions.push(trimmed);
      }
      if (captions.length) out.captions = captions;

      const descriptions = stop.description?.descriptions;
      if (Array.isArray(descriptions)) {
        const amenities = descriptions
          .map((d: any) => d?.text)
          .filter((t: any) => typeof t === "string" && t.trim());
        if (amenities.length) out.amenities = amenities;
      }

      return Object.keys(out).length ? out : null;
    })
    .filter((s: any): s is Record<string, any> => s !== null);

  if (stops.length === 0) return null;

  const out: Record<string, any> = { stops };
  if (typeof tour.name === "string" && tour.name.trim()) out.sectionTitle = tour.name;
  // Put sectionTitle first for readability - rebuild in the preferred key order.
  return "sectionTitle" in out ? { sectionTitle: out.sectionTitle, stops: out.stops } : out;
}

export function extractHighlights(pdp: any): any | null {
  const highlights = pdp?.highlights;
  if (!Array.isArray(highlights) || highlights.length === 0) return null;
  const mapped = highlights
    .map((h: any) => {
      // Live payloads now use headline/body; older ones used title/subtitle. Accept both.
      const title = localizedString(h?.headline) ?? localizedString(h?.title);
      // Interpolating first would turn a missing title into the literal string
      // "null: Free parking on premises", which .filter(Boolean) cannot catch.
      if (!title) return null;
      const sub = localizedString(h?.body) ?? localizedString(h?.subtitle);
      return sub ? `${title}: ${sub}` : title;
    })
    .filter(Boolean);

  return mapped.length ? { highlights: mapped } : null;
}

/** Finite personCapacity on pdpPresentation; null when missing/non-numeric. */
export function extractOccupancy(pdp: any): any | null {
  const capacity = pdp?.personCapacity;
  if (typeof capacity !== "number" || !Number.isFinite(capacity)) return null;
  return { personCapacity: capacity };
}

/**
 * bookingPrefetchData lives on section-tree metadata, not pdpPresentation.
 * Walks niobeClientData like findPdpPresentation — index 0 is not guaranteed.
 */
export function findBookingPrefetchData(clientData: any, listingId?: string): any | null {
  const prefetch = findListingSectionData(clientData, listingId, section => {
    const value = section.metadata?.bookingPrefetchData;
    return value && typeof value === "object" && !Array.isArray(value);
  })?.metadata?.bookingPrefetchData;
  return prefetch && typeof prefetch === "object" && !Array.isArray(prefetch) ? prefetch : null;
}

export function extractCancellationPolicies(prefetch: any): any | null {
  const policies = prefetch?.cancellationPolicies;
  if (!Array.isArray(policies) || policies.length === 0) return null;

  const mapped = policies
    .map((p: any) => {
      // Airbnb has shipped both snake_case (legacy) and camelCase keys.
      const name =
        p?.localized_cancellation_policy_name ??
        p?.localizedCancellationPolicyName ??
        null;
      if (!name) return null;

      const description =
        typeof p?.book_it_module_tooltip === "string"
          ? p.book_it_module_tooltip
          : typeof p?.bookItModuleTooltip === "string"
            ? p.bookItModuleTooltip
            : null;

      const priceType =
        p?.cancellation_policy_price_type ??
        p?.cancellationPolicyPriceType ??
        null;

      // Price field names vary and are often absent from the initial SSR payload.
      const price =
        p?.price ??
        p?.displayPrice?.amount ??
        p?.structuredDisplayPrice?.primaryLine?.price ??
        p?.optionalityPriceDetail?.price ??
        null;

      return {
        name,
        ...(description ? { description } : {}),
        ...(priceType ? { priceType } : {}),
        ...(price != null && price !== "" ? { price } : {}),
      };
    })
    .filter(Boolean);

  return mapped.length ? { cancellationPolicies: mapped } : null;
}

/** POLICIES_DEFAULT house rules: full sections first, then short preview list. */
export function extractHouseRules(policiesSection: any): any | null {
  if (!policiesSection || typeof policiesSection !== "object") return null;

  const label = (item: any) => {
    const title = item?.title;
    if (!title) return null;
    const sub =
      typeof item?.subtitle === "string"
        ? item.subtitle
        : item?.subtitle?.text;
    return sub ? `${title}: ${sub}` : title;
  };

  const sections = policiesSection.houseRulesSections;
  if (Array.isArray(sections) && sections.length > 0) {
    const mapped = sections
      .map((sec: any) => {
        const items = Array.isArray(sec?.items) ? sec.items : [];
        const labeled = items.map(label).filter(Boolean);
        return labeled.length ? { title: sec?.title, items: labeled } : null;
      })
      .filter(Boolean);

    if (mapped.length) {
      return {
        ...(policiesSection.title ? { title: policiesSection.title } : {}),
        ...(policiesSection.houseRulesTitle
          ? { houseRulesTitle: policiesSection.houseRulesTitle }
          : {}),
        houseRulesSections: mapped,
      };
    }
  }

  const preview = policiesSection.houseRules;
  if (Array.isArray(preview) && preview.length > 0) {
    const items = preview.map(label).filter(Boolean);
    if (items.length) {
      return {
        ...(policiesSection.houseRulesTitle
          ? { title: policiesSection.houseRulesTitle }
          : {}),
        houseRules: items,
      };
    }
  }

  return null;
}

/**
 * Host Superhost status (and optional passport stats) from
 * pdpPresentation.hostInfo.passportData.
 * MEET_YOUR_HOST sections arrive as stubs; the live boolean lives here.
 * Returns null when the branch is absent or isSuperhost is not a boolean.
 *
 * `stats` (Reviews / Rating / …) is projected when Airbnb includes it on the
 * hostInfo branch — as `passportData.stats` or `hostInfo.stats`. Each entry is
 * `{ label, value }`; malformed items are skipped rather than poisoning the rest.
 */
export function extractHostInfo(pdp: any): any | null {
  const hostInfo = pdp?.hostInfo;
  const passport = hostInfo?.passportData;
  if (!passport || typeof passport !== "object") return null;
  if (typeof passport.isSuperhost !== "boolean") return null;

  const out: Record<string, any> = { isSuperhost: passport.isSuperhost };
  if (typeof passport.name === "string" && passport.name.trim()) out.name = passport.name;
  if (typeof passport.titleText === "string" && passport.titleText.trim()) {
    out.titleText = passport.titleText;
  }

  const rawStats = Array.isArray(passport.stats)
    ? passport.stats
    : Array.isArray(hostInfo?.stats)
      ? hostInfo.stats
      : null;
  if (rawStats) {
    const stats = rawStats
      .map((s: any) => {
        if (!s || typeof s !== "object") return null;
        const label = typeof s.label === "string" ? s.label : null;
        const value =
          typeof s.value === "string" || typeof s.value === "number" ? s.value : null;
        if (label == null || value == null) return null;
        return { label, value: String(value) };
      })
      .filter(Boolean);
    if (stats.length) out.stats = stats;
  }

  return out;
}

#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import * as cheerio from "cheerio";
import { cleanObject, flattenArraysInObject, pickBySchema, diagnoseJsonPath, findPdpPresentation, keyAmenityGroups, decodeListingId, extractPriceBreakdown, extractBadgeType } from "./util.js";
import { AMENITIES, AMENITY_IDS } from "./amenities.js";
import { BUILDING_TYPES, applyBuildingType, validateBuildingType } from "./building-types.js";
import { extractRating, filterByRating, validateRatingOptions } from "./ratings.js";
import { paginateSearch, validatePaginationOptions, MAX_PAGES } from "./pagination.js";
import { sortSearchResults, validateSortOptions, SORT_FIELDS } from "./sorting.js";
import { filterByTotalPrice, validateTotalPriceOptions } from "./total-price.js";
import { dateNights, extractPricing, resolveCurrency } from "./pricing.js";
import { describeAvailability, filterByAvailability, FLEXIBLE_DATE_FILTERS } from "./availability.js";
import { normalizeListingInput, listingSections, extractListing } from "./listing.js";
import { fetchDatedBooking } from "./booking.js";
import { createAirbnbClient, AirbnbNetworkError } from "./network.js";
import { startHttpServer } from "./http-server.js";
import { createGeocoder } from "./geocoding.js";
import { BOUNDING_BOX_PROPERTIES, EXTRA_SEARCH_FILTER_PROPERTIES, getExplicitBounds, validateSearchBase, applyExtraSearchFilters, applyAmenityFilters, describeAmenityMatch } from "./search-filters.js";
import { compactSearchOutput } from "./search-output.js";
import { extractSearchPhotos } from "./search-photos.js";
import { AIRBNB_LISTING_REVIEWS_TOOL, normalizeReviewInput, fetchReviews } from "./reviews.js";
import { recoverListingDetails, reviewAggregateSchema } from "./listing-recovery.js";
import { discoverPartialStays as runPartialStayDiscovery, validatePartialOptions, DEFAULT_PARTIAL_SEARCHES, MAX_PARTIAL_SEARCHES } from "./partial-stays.js";
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

// Get version from package.json
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getVersion(): string {
  try {
    const packageJson = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));
    return process.env.MCP_SERVER_VERSION || packageJson.version || "unknown";
  } catch (error) {
    return process.env.MCP_SERVER_VERSION || "unknown";
  }
}

const VERSION = getVersion();

// Tool definitions
const AIRBNB_SEARCH_TOOL: Tool = {
  name: "airbnb_search",
  description: "Search for Airbnb listings with filters, optional automatic pagination using targetResults/maxPages, optional active shorter-stay discovery using discoverPartialStays, and local sorting using sortBy/sortOrder. Sorting covers only fetched results, not all Airbnb inventory. Provide direct links to the user. Clearly label partial stays and alternative dates using availability.label, and show the actual quoted dates and price. Check autoPagination for search coverage and continuation when enabled.",
  inputSchema: {
    type: "object",
    properties: {
      location: {
        type: "string",
        description: "Location to search for (city, state, etc.)"
      },
      ...BOUNDING_BOX_PROPERTIES,
      ...EXTRA_SEARCH_FILTER_PROPERTIES,
      compact: {
        type: "boolean",
        default: true,
        description: "Return compact search cards (default true) while preserving numeric pricing, quote dates, availability, ratings, filter diagnostics and dated URLs. Use false to retain Airbnb's UI containers."
      },
      placeId: {
        type: "string",
        description: "Google Maps Place ID (overrides the location parameter)"
      },
      checkin: {
        type: "string",
        description: "Start of the requested stay (YYYY-MM-DD). Supply with checkout to search availability. Enable discoverPartialStays to include clearly labeled partial-stay matches."
      },
      checkout: {
        type: "string",
        description: "End of the requested stay (YYYY-MM-DD); the checkout night is not included. Supply with checkin."
      },
      dateFlexibilityDays: {
        type: "integer",
        enum: [0, ...Object.keys(FLEXIBLE_DATE_FILTERS).map(Number)],
        description: "Search around check-in and check-out by ±1, ±2, ±3, ±7, or ±14 days. Requires both dates when greater than 0. Omit or use 0 for exact dates. Check each result's availability and pricing for the matched dates."
      },
      discoverPartialStays: {
        type: "boolean",
        default: false,
        description: "Toggle partial-stay results (default off). When on, retain Airbnb's suggested partial matches and actively search shorter stays wholly within checkin/checkout. Requires both dates; cannot be combined with cursor. Partial results show the actual dates and nights covered."
      },
      minPartialNights: {
        type: "integer",
        minimum: 1,
        default: 2,
        description: "Minimum nights for actively discovered shorter stays (default 2). Requires discoverPartialStays."
      },
      maxPartialSearches: {
        type: "integer",
        minimum: 1,
        maximum: MAX_PARTIAL_SEARCHES,
        default: DEFAULT_PARTIAL_SEARCHES,
        description: "Maximum extra date-window searches (default 6, maximum 8). Longest shorter stays are tried first, with a 20-second discovery budget. Check partialStayDiscovery for search coverage. Requires discoverPartialStays."
      },
      adults: {
        type: "integer",
        minimum: 1,
        description: "Number of adults"
      },
      children: {
        type: "integer",
        minimum: 0,
        description: "Number of children"
      },
      infants: {
        type: "integer",
        minimum: 0,
        description: "Number of infants"
      },
      pets: {
        type: "integer",
        minimum: 0,
        description: "Number of pets"
      },
      minPrice: {
        type: "number",
        description: "Minimum nightly price in the selected currency (Airbnb's nightly-price filter)"
      },
      maxPrice: {
        type: "number",
        description: "Maximum nightly price in the selected currency (Airbnb's nightly-price filter)"
      },
      maxTotalPrice: {
        type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
        description: "Inclusive maximum quoted stay total, e.g. 1500. Requires currency. Applied locally before pagination targets and sorting, including partial stays (whose totals cover only their quoted dates). Unknown totals/currencies, currency mismatches and unknown/inconsistent quote dates are excluded. Taxes/fees may be excluded or unknown; inspect pricing. Zero means a zero budget; omit for no cap."
      },
      currency: {
        type: "string",
        pattern: "^[A-Z]{3}$",
        description: "Requested currency code, e.g. USD, EUR, or GBP. Prices report the currency actually returned by Airbnb; omit to use Airbnb's default."
      },
      minBedrooms: {
        type: "integer",
        minimum: 0,
        description: "Minimum number of bedrooms (whole number; omit or use 0 for any)"
      },
      minBeds: {
        type: "integer",
        minimum: 0,
        description: "Minimum number of beds, independently of bedrooms or guest count (whole number; omit or use 0 for any)"
      },
      minBathrooms: {
        type: "integer",
        minimum: 0,
        description: "Minimum number of bathrooms (whole number; omit or use 0 for any). Fractional minimums are not supported by Airbnb."
      },
      amenities: {
        type: "array",
        items: { type: "string", enum: Object.keys(AMENITY_IDS) },
        description: "Required amenities, e.g. ['wifi', 'kitchen', 'free_parking']. Use airbnb_list_amenities for labels and descriptions. All selected amenities are requested together. Omit or use [] for any; duplicates are ignored."
      },
      minRating: {
        type: "number",
        minimum: 0,
        maximum: 5,
        description: "Minimum listing rating out of 5, e.g. 4.5. Applied locally to each fetched result page, including partial stays. Unknown ratings are excluded when positive. Omit or use 0 for no minimum; use the pagination cursor to check further pages."
      },
      minReviewCount: {
        type: "integer",
        minimum: 0,
        description: "Minimum number of listing reviews, e.g. 10. Applied locally to each fetched result page, including partial stays. Unknown counts are excluded when positive. Omit or use 0 for no minimum."
      },
      cursor: {
        type: "string",
        description: "Base64-encoded string used for Pagination"
      },
      targetResults: {
        type: "integer", minimum: 1, maximum: 100,
        description: "Opt into automatic pagination: seek this many unique results after filtering. Returns whole pages, so the target may be exceeded. Main search only; shorter-stay discovery runs afterward. Extra pages have a shared 15-second budget. Omit for one page."
      },
      sortBy: {
        type: "string", enum: [...SORT_FIELDS],
        description: "Sort fetched results locally after pagination and partial-stay discovery. recommended (default) preserves existing order. nightly_price uses average quoted total per night; total_price compares only identical quoted dates. Price sorts keep currencies separate. rating, review_count and nights_covered default descending; price defaults ascending. Missing values go last. nights_covered requires dates. Does not fetch additional pages or globally sort Airbnb inventory."
      },
      sortOrder: {
        type: "string", enum: ["asc", "desc"],
        description: "Override the sort direction. Requires sortBy other than recommended. Price groups retain first-appearance order regardless of direction."
      },
      maxPages: {
        type: "integer", minimum: 1, maximum: MAX_PAGES, default: 3,
        description: "Maximum main-search pages including the first (default 3, maximum 5). Requires targetResults. Check autoPagination for the stop reason and continuation cursor."
      },
      propertyType: {
        type: "string",
        enum: ["entire_home", "private_room", "shared_room", "hotel_room"],
        description: "Filter by room type: 'entire_home' (entire homes/apartments), 'private_room' (private rooms), 'shared_room' (shared/dorm-style rooms), 'hotel_room' (hotel rooms). Use buildingType separately to select houses, apartments, cabins, etc."
      },
      buildingType: {
        type: "string",
        enum: Object.keys(BUILDING_TYPES),
        description: "Filter by building type, independently of propertyType (room type). Choose house, apartment, guesthouse, hotel, cabin, or villa. House/apartment/guesthouse are Airbnb's broad groups and can include related types such as condos or guest suites. Omit for any building type."
      },
      ignoreRobotsText: {
        type: "boolean",
        description: "Ignore robots.txt rules for this request"
      }
    },
    required: ["location"]
  }
};

const AIRBNB_LISTING_DETAILS_TOOL: Tool = {
  name: "airbnb_listing_details",
  description: "Get public details from an Airbnb listing URL or ID: description, rooms, amenities, host, photos, ratings, location, rules and safety information. With checkin and checkout, also check live availability and a dated quote for the supplied guests, including nightly/total prices and any cancellation summary. Clearly distinguish checked, unavailable and failed/unknown quotes; do not treat the quote as a reservation. Provide a direct listing link.",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "The Airbnb listing ID (provide id or url)"
      },
      url: {
        type: "string",
        description: "Full Airbnb listing URL containing /rooms/ID. Dates, guest counts and currency are read from the URL; explicit arguments override them. Short share links are not supported."
      },
      currency: {
        type: "string",
        pattern: "^[A-Z]{3}$",
        description: "Requested currency code, for example USD or EUR"
      },
      checkin: {
        type: "string",
        description: "Check-in date (YYYY-MM-DD)"
      },
      checkout: {
        type: "string",
        description: "Check-out date (YYYY-MM-DD)"
      },
      adults: {
        type: "integer",
        minimum: 1,
        description: "Number of adults"
      },
      children: {
        type: "integer",
        minimum: 0,
        description: "Number of children"
      },
      infants: {
        type: "integer",
        minimum: 0,
        description: "Number of infants"
      },
      pets: {
        type: "integer",
        minimum: 0,
        description: "Number of pets"
      },
      ignoreRobotsText: {
        type: "boolean",
        description: "Ignore robots.txt rules for this request"
      }
    },
    anyOf: [{ required: ["id"] }, { required: ["url"] }]
  }
};

const AIRBNB_LIST_AMENITIES_TOOL: Tool = {
  name: "airbnb_list_amenities",
  description: "List supported amenity search filters with names, labels, and descriptions. Use the names in airbnb_search. This local catalog does not report availability at a location or property; use airbnb_listing_details for a property's amenities.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
};

const AIRBNB_TOOLS = [
  AIRBNB_SEARCH_TOOL,
  AIRBNB_LISTING_DETAILS_TOOL,
  AIRBNB_LISTING_REVIEWS_TOOL,
  AIRBNB_LIST_AMENITIES_TOOL,
] as const;

// Airbnb's room categories are distinct from its numeric building-type IDs.
const ROOM_TYPES: Record<string, string> = {
  entire_home: "Entire home/apt",
  private_room: "Private room",
  shared_room: "Shared room",
  hotel_room: "Hotel room",
};

// Configuration from environment variables (set by DXT host)
const IGNORE_ROBOTS_TXT = process.env.IGNORE_ROBOTS_TXT === "true" || process.argv.slice(2).includes("--ignore-robots-txt");
// When true, skip the Photon/Nominatim geocoding step and let Airbnb's own
// server-side geocoder handle the location string. Defaults to false so the
// fix for non-US locations stays on by default; users who want zero third-party
// outbound calls can opt out by setting DISABLE_GEOCODING=true.
const DISABLE_GEOCODING = process.env.DISABLE_GEOCODING === "true";

// All Airbnb requests share pacing, regional handoffs and robots policy.
const airbnb = createAirbnbClient({
  baseUrl: process.env.AIRBNB_BASE_URL,
  ignoreRobotsTxt: IGNORE_ROBOTS_TXT,
  minIntervalMs: process.env.AIRBNB_MIN_REQUEST_INTERVAL_MS === undefined ? undefined : Number(process.env.AIRBNB_MIN_REQUEST_INTERVAL_MS),
  maxRetries: process.env.AIRBNB_MAX_RETRIES === undefined ? undefined : Number(process.env.AIRBNB_MAX_RETRIES),
});
const geocodeLocation = createGeocoder({ version: VERSION, log });

function findSearchResults(clientData: any): any {
  for (const entry of clientData?.niobeClientData ?? []) {
    const results = entry?.[1]?.data?.presentation?.staysSearch?.results;
    if (Array.isArray(results?.searchResults)) return results;
  }
  throw new Error("No staysSearch results array found in page data");
}

// API handlers
async function handleAirbnbSearch(params: any, prepared?: { url: URL; timeoutMs: number; includePartialStays?: boolean }): Promise<any> {
  try { validateSearchBase(params); validatePartialOptions(params); validateBuildingType(params.buildingType); validateRatingOptions(params); validatePaginationOptions(params); validateSortOptions(params); validateTotalPriceOptions(params); }
  catch (error) { throw new McpError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)); }
  const {
    location,
    placeId,
    checkin,
    checkout,
    dateFlexibilityDays = 0,
    adults = 1,
    children = 0,
    infants = 0,
    pets = 0,
    minPrice,
    maxPrice,
    currency,
    minBedrooms,
    minBeds,
    minBathrooms,
    amenities,
    cursor,
    propertyType,
    ignoreRobotsText = false,
  } = params;

  if (currency !== undefined && (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency))) {
    throw new McpError(ErrorCode.InvalidParams, "currency must be a three-letter uppercase code, e.g. USD or EUR");
  }
  if ((checkin !== undefined || checkout !== undefined) && dateNights(checkin, checkout) === null) {
    throw new McpError(ErrorCode.InvalidParams, "Provide both checkin and checkout as valid YYYY-MM-DD dates, with checkout after checkin");
  }
  if (typeof dateFlexibilityDays !== "number" || !Number.isInteger(dateFlexibilityDays) ||
      (dateFlexibilityDays !== 0 && !Object.prototype.hasOwnProperty.call(FLEXIBLE_DATE_FILTERS, dateFlexibilityDays))) {
    throw new McpError(ErrorCode.InvalidParams, "dateFlexibilityDays must be one of: 0, 1, 2, 3, 7, 14");
  }
  if (dateFlexibilityDays > 0 && dateNights(checkin, checkout) === null) {
    throw new McpError(ErrorCode.InvalidParams, "dateFlexibilityDays requires both checkin and checkout");
  }

  for (const [name, value] of Object.entries({ minBedrooms, minBeds, minBathrooms })) {
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
      throw new McpError(ErrorCode.InvalidParams, `${name} must be a non-negative whole number`);
    }
  }

  if (amenities !== undefined && (!Array.isArray(amenities) || amenities.some(
    (amenity: unknown) => typeof amenity !== "string" || !Object.prototype.hasOwnProperty.call(AMENITY_IDS, amenity)
  ))) {
    throw new McpError(ErrorCode.InvalidParams, `amenities must be an array containing only: ${Object.keys(AMENITY_IDS).join(", ")}`);
  }

  if (propertyType !== undefined && (typeof propertyType !== "string" || !Object.prototype.hasOwnProperty.call(ROOM_TYPES, propertyType))) {
    throw new McpError(ErrorCode.InvalidParams, `propertyType must be one of: ${Object.keys(ROOM_TYPES).join(", ")}`);
  }

  // Build search URL
  // Airbnb path segments use "--" as the separator (e.g. "Paris--France"),
  // not URL-encoded punctuation.  encodeURIComponent turns commas into %2C
  // which confuses Airbnb's geocoder (e.g. Paris → Barneville-Carteret).
  const slug = location.trim()
    .replace(/,\s*/g, "--")   // "Paris, France" → "Paris--France"
    .replace(/\s+/g, "-");    // remaining spaces → single dash
  let searchUrl = prepared ? new URL(prepared.url) : new URL(`${airbnb.baseUrl}/s/${encodeURIComponent(slug)}/homes`);

  const adults_int = parseInt(adults.toString());
  const children_int = parseInt(children.toString());
  const infants_int = parseInt(infants.toString());
  const pets_int = parseInt(pets.toString());

  if (!prepared) {
    // Add placeId
    if (placeId) searchUrl.searchParams.append("place_id", placeId);

    // Geocode and add bounding box to fix broken server-side geocoding.
    // Skipped when placeId is supplied (Airbnb's place lookup is reliable for those)
    // or when DISABLE_GEOCODING=true (user opt-out from third-party calls).
    const explicitBounds = getExplicitBounds(params);
    if (explicitBounds || (!placeId && !DISABLE_GEOCODING)) {
      const coords = explicitBounds ?? await geocodeLocation(location.trim());
      if (coords) {
        searchUrl.searchParams.append("ne_lat", coords.ne_lat);
        searchUrl.searchParams.append("ne_lng", coords.ne_lng);
        searchUrl.searchParams.append("sw_lat", coords.sw_lat);
        searchUrl.searchParams.append("sw_lng", coords.sw_lng);
      }
    }

    // Add query parameters
    if (checkin) searchUrl.searchParams.append("checkin", checkin);
    if (checkout) searchUrl.searchParams.append("checkout", checkout);
    if (dateFlexibilityDays > 0) searchUrl.searchParams.append("flexible_date_search_filter_type", FLEXIBLE_DATE_FILTERS[dateFlexibilityDays]);
    if (currency !== undefined) searchUrl.searchParams.append("currency", currency);

    // Add guests
    const totalGuests = adults_int + children_int;
    if (totalGuests > 0) {
      searchUrl.searchParams.append("adults", adults_int.toString());
      searchUrl.searchParams.append("children", children_int.toString());
      searchUrl.searchParams.append("infants", infants_int.toString());
      searchUrl.searchParams.append("pets", pets_int.toString());
    }

    // Add price range
    if (minPrice != null) searchUrl.searchParams.append("price_min", minPrice.toString());
    if (maxPrice != null) searchUrl.searchParams.append("price_max", maxPrice.toString());
    if (minPrice != null || maxPrice != null) searchUrl.searchParams.append("price_filter_input_type", "0");

    // Airbnb applies these minimums before pagination; 0 means no restriction.
    if (minBedrooms !== undefined) searchUrl.searchParams.append("min_bedrooms", minBedrooms.toString());
    if (minBeds !== undefined) searchUrl.searchParams.append("min_beds", minBeds.toString());
    if (minBathrooms !== undefined) searchUrl.searchParams.append("min_bathrooms", minBathrooms.toString());

    applyAmenityFilters(searchUrl, amenities);
    applyExtraSearchFilters(searchUrl, params);

    // Keep the public parameter name, but send Airbnb's room-type filter.
    if (propertyType !== undefined) {
      searchUrl.searchParams.append("room_types[]", ROOM_TYPES[propertyType]);
    }
    applyBuildingType(searchUrl, params.buildingType);

    // Add cursor for pagination
    if (cursor) {
      searchUrl.searchParams.append("cursor", cursor);
    }

  }

  const allowSearchResultSchema: Record<string, any> = {
    title: true,
    demandStayListing : {
      id: true,
      description: true,
      location: true,
    },
    badges: {
      text: true,
    },
    structuredContent: {
      mapCategoryInfo: {
        body: true
      },
      mapSecondaryLine: {
        body: true
      },
      primaryLine: {
        body: true
      },
      secondaryLine: {
        body: true
      },
    },
    avgRatingA11yLabel: true,
    avgRatingLocalized: true,
    listingParamOverrides: true,
    structuredDisplayPrice: {
      primaryLine: {
        accessibilityLabel: true,
      },
      secondaryLine: {
        accessibilityLabel: true,
      },
      explanationData: {
        title: true,
        priceDetails: {
          items: {
            description: true,
            priceString: true
          }
        }
      }
    },
    // contextualPictures: {
    //   picture: true
    // }
  };

  try {
    log('info', 'Performing Airbnb search', { location, checkin, checkout, adults, children });

    const page = await airbnb.fetchPage(searchUrl, { timeoutMs: prepared?.timeoutMs, ignoreRobotsTxt: ignoreRobotsText });
    searchUrl = new URL(page.url);
    const $ = cheerio.load(page.html);

    let staysSearchResults: any = {};
    let scriptContent = '';

    try {
      const scriptElement = $("#data-deferred-state-0").first();
      if (scriptElement.length === 0) {
        throw new Error("Could not find data script element - page structure may have changed");
      }

      scriptContent = $(scriptElement).text();
      if (!scriptContent) {
        throw new Error("Data script element is empty");
      }

      const clientData = JSON.parse(scriptContent);
      const results = findSearchResults(clientData);
      let resolvedCurrency: string | null = null;
      try {
        resolvedCurrency = resolveCurrency(JSON.parse($("#data-injector-instances").text()));
      } catch {
        // Missing currency metadata must not turn an ambiguous symbol into USD.
      }
      const pricing = results.searchResults.map((result: any) => extractPricing(result, {
        currency: resolvedCurrency, requestedCurrency: currency, checkin, checkout
      }));
      const ratings = results.searchResults.map((result: any) => extractRating(result));
      const enrichment = results.searchResults.map((result: any) => ({
        ...extractSearchPhotos(result),
        priceBreakdown: extractPriceBreakdown(result),
        badgeType: extractBadgeType(result),
        amenityMatch: describeAmenityMatch(result, amenities),
      }));
      cleanObject(results);

      const searchResults = results.searchResults
          .map((result: any) => flattenArraysInObject(pickBySchema(result, allowSearchResultSchema)))
          .flatMap((result: any, index: number) => {
            const id = decodeListingId(result.demandStayListing?.id);
            // A malformed card must not invalidate every usable listing on the page.
            if (!id) return [];
            const quote = pricing[index];
            const availability = describeAvailability(quote, { checkin, checkout, dateFlexibilityDays });
            const listingUrl = new URL(`/rooms/${id}`, searchUrl.origin);
            if (quote.checkin && quote.checkout) {
              listingUrl.searchParams.set("check_in", quote.checkin);
              listingUrl.searchParams.set("check_out", quote.checkout);
            }
            for (const [name, count] of Object.entries({ adults: adults_int, children: children_int, infants: infants_int, pets: pets_int })) {
              listingUrl.searchParams.set(name, count.toString());
            }
            if (quote.currency) listingUrl.searchParams.set("currency", quote.currency);
            return [{ ...result, id, url: listingUrl.toString(), ...ratings[index], ...enrichment[index], pricing: quote, availability }];
          });
      const available = filterByAvailability(searchResults, checkin !== undefined && checkout !== undefined, params.discoverPartialStays === true || prepared?.includePartialStays === true);
      const rated = filterByRating(available.searchResults as any[], params);
      const budgeted = filterByTotalPrice(rated.searchResults, params);
      staysSearchResults = {
        ...available,
        ...rated,
        ...budgeted,
        availabilityFilter: {
          ...available.availabilityFilter,
          partialStayResults: budgeted.searchResults.filter((row: any) => row.availability.matchType === "partial_stay").length,
        },
        paginationInfo: results.paginationInfo,
        parseDiagnostics: { skippedMalformedListings: results.searchResults.length - searchResults.length, scope: "initial_page" },
        retrievedAt: new Date().toISOString()
      }

      log('info', 'Search completed successfully', {
        resultCount: staysSearchResults.searchResults?.length || 0
      });
    } catch (parseError) {
      let parsedRaw: any = null;
      try { parsedRaw = JSON.parse(scriptContent); } catch (_) {}
      const searchPath = ['niobeClientData', '0', '1', 'data', 'presentation', 'staysSearch', 'results'];
      const diagnosis = parsedRaw ? diagnoseJsonPath(parsedRaw, searchPath) : 'Could not parse script content as JSON';

      log('error', 'Failed to parse search results', {
        error: parseError instanceof Error ? parseError.message : String(parseError),
        diagnosis,
        url: searchUrl.toString()
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: "Failed to parse search results from Airbnb. The page structure may have changed.",
            details: parseError instanceof Error ? parseError.message : String(parseError),
            diagnosis,
            searchUrl: searchUrl.toString()
          }, null, 2)
        }],
        isError: true
      };
    }

    if (!prepared && params.targetResults !== undefined) {
      staysSearchResults = await paginateSearch(staysSearchResults, searchUrl, { targetResults: params.targetResults, maxPages: params.maxPages }, async (url, timeoutMs) => {
        const result = await handleAirbnbSearch(params, { url, timeoutMs });
        const page = JSON.parse(result.content[0].text);
        if (result.isError) throw new Error(page.error ?? "Pagination search failed");
        return page;
      });
    }

    if (!prepared && params.discoverPartialStays) {
      staysSearchResults = await runPartialStayDiscovery(staysSearchResults, searchUrl, {
        checkin, checkout, dateFlexibilityDays,
        minPartialNights: params.minPartialNights, maxPartialSearches: params.maxPartialSearches,
      }, async (url, timeoutMs) => {
        const result = await handleAirbnbSearch({
          ...params, checkin: url.searchParams.get("checkin"), checkout: url.searchParams.get("checkout"),
          dateFlexibilityDays: 0, cursor: undefined, targetResults: undefined, maxPages: undefined,
          discoverPartialStays: false, minPartialNights: undefined, maxPartialSearches: undefined,
        }, { url, timeoutMs, includePartialStays: true });
        const page = JSON.parse(result.content[0].text);
        if (result.isError) throw new Error(page.error ?? "Shorter-stay search failed");
        return page;
      });
    }

    if (!prepared) {
      staysSearchResults = { ...staysSearchResults, ...sortSearchResults(staysSearchResults.searchResults, params) };
      if (params.compact !== false) staysSearchResults = compactSearchOutput(staysSearchResults, searchUrl.origin);
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          searchUrl: searchUrl.toString(),
          ...staysSearchResults
        }, null, 2)
      }],
      isError: false
    };
  } catch (error) {
    log('error', 'Search request failed', {
      error: error instanceof Error ? error.message : String(error),
      url: searchUrl.toString()
    });

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof AirbnbNetworkError ? { code: error.code, status: error.status, retryAfterMs: error.retryAfterMs } : {}),
          searchUrl: searchUrl.toString(),
          timestamp: new Date().toISOString()
        }, null, 2)
      }],
      isError: true
    };
  }
}

async function handleAirbnbListingDetails(params: any) {
  let context: ReturnType<typeof normalizeListingInput>;
  try {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Listing arguments must be an object");
    if (params.ignoreRobotsText !== undefined && typeof params.ignoreRobotsText !== "boolean") throw new Error("ignoreRobotsText must be a boolean");
    context = normalizeListingInput(params);
  }
  catch (error) { throw new McpError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)); }
  const { id, checkin, checkout } = context;
  let listingUrl = context.listingUrl;
  const ignoreRobotsText = params.ignoreRobotsText ?? false;

  const allowSectionSchema: Record<string, any> = {
    "REVIEWS_DEFAULT": reviewAggregateSchema,
    "LOCATION_DEFAULT": {
      lat: true,
      lng: true,
      subtitle: true,
      title: true
    },
    "POLICIES_DEFAULT": {
      title: true,
      houseRulesTitle: true,
      houseRules: {
        title: true,
        subtitle: true
      },
      houseRulesSections: {
        title: true,
        items : {
          title: true,
          subtitle: true
        }
      }
    },
    "HIGHLIGHTS_DEFAULT": {
      highlights: {
        title: true,
        subtitle: true,
        headline: true,
        body: true
      }
    },
    "DESCRIPTION_DEFAULT": {
      htmlDescription: {
        htmlText: true
      }
    },
    "AMENITIES_DEFAULT": {
      title: true,
      seeAllAmenitiesGroups: {
        title: true,
        amenities: {
          title: true
        }
      }
    },
    //"AVAILABLITY_CALENDAR_DEFAULT": true,
  };

  try {
    log('info', 'Fetching listing details', { id, checkin, checkout });

    const page = await airbnb.fetchPage(listingUrl, { ignoreRobotsTxt: ignoreRobotsText });
    listingUrl = new URL(page.url);
    context.listingUrl = listingUrl;
    const html = page.html;
    const $ = cheerio.load(html);

    // Always an array. A consumer doing details.find(...) should never meet an object.
    let details: any[] = [];
    let listing: ReturnType<typeof extractListing> | undefined;
    let scriptContent = '';

    try {
      const scriptElement = $("#data-deferred-state-0").first();
      if (scriptElement.length === 0) {
        throw new Error("Could not find data script element - page structure may have changed");
      }

      scriptContent = $(scriptElement).text();
      if (!scriptContent) {
        throw new Error("Data script element is empty");
      }

      const clientData = JSON.parse(scriptContent);
      const sections = listingSections(clientData, id);
      if (!sections.length && !findPdpPresentation(clientData, id)) throw new Error("No listing details found in page data");
      listing = extractListing(clientData, html, context);
      sections.forEach((section: any) => cleanObject(section));

      let extracted: any[] = sections
        .filter((section: any) => allowSectionSchema.hasOwnProperty(section.sectionId))
        .map((section: any) => {
          return {
            id: section.sectionId,
            ...flattenArraysInObject(keyAmenityGroups(pickBySchema(section.section, allowSectionSchema[section.sectionId])))
          }
        });

      details = recoverListingDetails(clientData, extracted, id);
      log('info', 'Listing details fetched successfully', { id, sectionsFound: details.length });
    } catch (parseError) {
      let parsedRaw: any = null;
      try { parsedRaw = JSON.parse(scriptContent); } catch (_) {}
      const detailsPath = ['niobeClientData', '0', '1', 'data', 'presentation', 'stayProductDetailPage', 'sections', 'sections'];
      const diagnosis = parsedRaw ? diagnoseJsonPath(parsedRaw, detailsPath) : 'Could not parse script content as JSON';

      log('error', 'Failed to parse listing details', {
        error: parseError instanceof Error ? parseError.message : String(parseError),
        diagnosis,
        id,
        url: listingUrl.toString()
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: "Failed to parse listing details from Airbnb. The page structure may have changed.",
            details: parseError instanceof Error ? parseError.message : String(parseError),
            diagnosis,
            listingUrl: listingUrl.toString()
          }, null, 2)
        }],
        isError: true
      };
    }

    if (listing && checkin && checkout) {
      const datedBooking = await fetchDatedBooking(html, context,
        (url, timeoutMs) => airbnb.isAllowed(url, { timeoutMs, ignoreRobotsTxt: ignoreRobotsText }),
        (url, headers, timeoutMs) => airbnb.fetchText(url, { headers, timeoutMs, ignoreRobotsTxt: ignoreRobotsText }));
      listing = { ...listing, booking: { ...listing.booking, ...datedBooking } };
      listing.coverage.note = "Public listing details plus a dated booking lookup. Check booking.quoteStatus and datesVerified before quoting availability. Full review history, calendar and cancellation terms are not included.";
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          listingUrl: listingUrl.toString(),
          listingId: id,
          retrievedAt: new Date().toISOString(),
          listing,
          details: details
        }, null, 2)
      }],
      isError: false
    };
  } catch (error) {
    log('error', 'Listing details request failed', {
      error: error instanceof Error ? error.message : String(error),
      id,
      url: listingUrl.toString()
    });

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof AirbnbNetworkError ? { code: error.code, status: error.status, retryAfterMs: error.retryAfterMs } : {}),
          listingUrl: listingUrl.toString(),
          timestamp: new Date().toISOString()
        }, null, 2)
      }],
      isError: true
    };
  }
}

// Keep diagnostics off the MCP protocol stream.
function log(level: 'info' | 'warn' | 'error', message: string, data?: any) {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] [${level.toUpperCase()}] ${message}`;

  if (data) {
    console.error(`${logMessage}:`, JSON.stringify(data, null, 2));
  } else {
    console.error(logMessage);
  }
}

// One protocol server per HTTP request; the network/geocoding clients above are shared.
function createServer(): Server {
  const server = new Server(
    {
      name: "airbnb",
      version: VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // Set up request handlers
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: AIRBNB_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const startTime = Date.now();

    try {
      // Validate request parameters
      if (!request.params.name) {
        throw new McpError(ErrorCode.InvalidParams, "Tool name is required");
      }

      if (!request.params.arguments && request.params.name !== "airbnb_list_amenities") {
        throw new McpError(ErrorCode.InvalidParams, "Tool arguments are required");
      }

      log('info', 'Tool call received', {
        tool: request.params.name,
        arguments: request.params.arguments
      });

      let result;
      switch (request.params.name) {
        case "airbnb_list_amenities": {
          if (Object.keys(request.params.arguments ?? {}).length > 0) {
            throw new McpError(ErrorCode.InvalidParams, "airbnb_list_amenities takes no arguments");
          }
          result = {
            content: [{
              type: "text",
              text: JSON.stringify({
                amenities: Object.entries(AMENITIES).map(([name, { label, description }]) => ({ name, label, description })),
                usage: "Pass amenity names in airbnb_search's amenities array. All selected amenities are requested together, but Airbnb can relax filters; inspect each result's amenityMatch. Not reported relaxed does not prove an amenity is present. Use airbnb_listing_details to check a property's amenities and access conditions."
              }, null, 2)
            }],
            isError: false
          };
          break;
        }

        case "airbnb_search": {
          result = await handleAirbnbSearch(request.params.arguments);
          break;
        }

        case "airbnb_listing_reviews": {
          let context: ReturnType<typeof normalizeReviewInput>;
          try { context = normalizeReviewInput(request.params.arguments); }
          catch (error) { throw new McpError(ErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)); }
          const reviews = await fetchReviews(context, airbnb);
          result = { content: [{ type: "text", text: JSON.stringify(reviews, null, 2) }], isError: reviews.status !== "ok" };
          break;
        }

        case "airbnb_listing_details": {
          result = await handleAirbnbListingDetails(request.params.arguments);
          break;
        }

        default:
          throw new McpError(
            ErrorCode.MethodNotFound,
            `Unknown tool: ${request.params.name}`
          );
      }

      const duration = Date.now() - startTime;
      log('info', 'Tool call completed', {
        tool: request.params.name,
        duration: `${duration}ms`,
        success: !result.isError
      });

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      log('error', 'Tool call failed', {
        tool: request.params.name,
        duration: `${duration}ms`,
        error: error instanceof Error ? error.message : String(error)
      });

      if (error instanceof McpError) {
        throw error;
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString()
          }, null, 2)
        }],
        isError: true
      };
    }
  });

  return server;
}

log('info', 'Airbnb MCP Server starting', {
  version: VERSION,
  ignoreRobotsTxt: IGNORE_ROBOTS_TXT,
  disableGeocoding: DISABLE_GEOCODING,
  baseUrl: airbnb.baseUrl,
  nodeVersion: process.version,
  platform: process.platform
});

async function runServer() {
  const mode = process.env.MCP_TRANSPORT ?? "stdio";
  let close: () => Promise<void>;
  if (mode === "http") {
    const http = await startHttpServer({ createServer, log });
    close = http.close;
    log('info', 'Airbnb MCP Server running over HTTP', { host: http.host, port: http.port, version: VERSION });
  } else if (mode === "stdio") {
    const server = createServer();
    await server.connect(new StdioServerTransport());
    close = () => server.close();
    log('info', 'Airbnb MCP Server running on stdio', { version: VERSION, robotsRespected: !IGNORE_ROBOTS_TXT });
  } else {
    throw new Error("MCP_TRANSPORT must be stdio or http");
  }
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void close().then(() => process.exit(0)).catch(error => {
      log('error', 'Server shutdown failed', { error: error instanceof Error ? error.message : String(error) });
      process.exit(1);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

runServer().catch((error) => {
  log('error', 'Fatal error running server', {
    error: error instanceof Error ? error.message : String(error)
  });
  process.exit(1);
});

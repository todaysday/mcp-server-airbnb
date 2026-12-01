import test from "node:test";
import assert from "node:assert/strict";
import { AMENITIES, AMENITY_IDS } from "./dist/amenities.js";
import {
  validateSearchBase, applyExtraSearchFilters, applyAmenityFilters,
  describeAmenityMatch, EXTRA_SEARCH_FILTER_PROPERTIES, HOST_LANGUAGES,
  getExplicitBounds, BOUNDING_BOX_PROPERTIES,
} from "./dist/search-filters.js";

test("search base validation preserves every existing search option", () => {
  const params = Object.freeze({
    location: "Paris", checkin: "2027-02-01", checkout: "2027-02-10", adults: 2,
    currency: "EUR", targetResults: 20, maxPages: 3, discoverPartialStays: true,
    minPartialNights: 3, maxPartialSearches: 4, buildingType: "apartment",
    minRating: 4.7, minReviewCount: 10, sortBy: "total_price", sortOrder: "asc",
    maxTotalPrice: 2000, minBedrooms: 1, minBeds: 2, amenities: ["wifi"],
    hostLanguages: ["en", "fr"], compact: true, privateBathroom: false,
  });
  const before = JSON.stringify(params);
  validateSearchBase(params);
  assert.equal(JSON.stringify(params), before);
});

test("search base rejects wrong types and invalid ranges without coercion", () => {
  for (const value of [null, [], "Paris", 1]) assert.throws(() => validateSearchBase(value), /object/);
  for (const value of [undefined, null, "", " ", 12, "a".repeat(201), "Paris\n"]) {
    assert.throws(() => validateSearchBase({ location: value }), /location/);
  }
  for (const [name, values] of Object.entries({
    adults: [0, -1, 1.5, "2", null, Infinity, Number.MAX_SAFE_INTEGER + 1],
    children: [-1, 0.5, "0", null], infants: [-1, true], pets: [-1, "1"],
    minPrice: [-1, NaN, Infinity, "100", null], maxPrice: [-1, "0", Number.MAX_SAFE_INTEGER + 1],
    placeId: [null, "", 123], cursor: [null, "", false],
    hostLanguages: ["en", ["EN"], ["English"], ["en", 1], null],
    amenities: ["wifi", ["WiFi"], ["constructor"], ["__proto__"], null],
  })) {
    for (const value of values) assert.throws(() => validateSearchBase({ location: "Paris", [name]: value }), new RegExp(name));
  }
  for (const name of ["privateBathroom", "instantBook", "guestFavorite", "luxe", "superhost", "ignoreRobotsText", "compact", "discoverPartialStays"]) {
    assert.throws(() => validateSearchBase({ location: "Paris", [name]: "false" }), new RegExp(name));
  }
  assert.throws(() => validateSearchBase({ location: "Paris", minPrice: 20, maxPrice: 10 }), /minPrice.*maxPrice/);
  validateSearchBase({ location: "Paris", adults: 1, children: 0, infants: 0, pets: 0, minPrice: 0, maxPrice: 0, hostLanguages: [], amenities: [] });
});

test("extra filters use their intended query parameters and preserve combined tags", () => {
  const url = new URL("https://www.airbnb.com/s/Paris/homes?kg_and_tags%5B%5D=Tag%3A9613");
  const params = {
    location: "Paris", privateBathroom: true, instantBook: true, guestFavorite: true,
    luxe: true, superhost: true, hostLanguages: ["en", "fr", "en"],
    amenities: ["wifi", "waterfront", "step_free_shower", "wifi"],
  };
  validateSearchBase(params);
  for (let i = 0; i < 2; i++) {
    applyExtraSearchFilters(url, params);
    applyAmenityFilters(url, params.amenities);
  }
  assert.deepEqual(url.searchParams.getAll("kg_and_tags[]"), ["Tag:9613", "Tag:686"]);
  assert.deepEqual(url.searchParams.getAll("amenities[]"), ["4", "296"]);
  assert.deepEqual(url.searchParams.getAll("host_languages[]"), ["en", "fr"]);
  assert.deepEqual(url.searchParams.getAll("bathroom_privacy[]"), ["ENSUITE"]);
  assert.equal(url.searchParams.get("ib"), "true");
  assert.equal(url.searchParams.get("guest_favorite"), "true");
  assert.equal(url.searchParams.get("tier_ids[]"), "2");
  assert.equal(url.searchParams.get("superhost"), "true");
  const unfiltered = new URL("https://www.airbnb.com/");
  applyExtraSearchFilters(unfiltered, { privateBathroom: false, instantBook: false, guestFavorite: false, luxe: false, superhost: false });
  assert.equal(unfiltered.search, "");
});

test("catalog and language discovery retain their public contracts", () => {
  assert.deepEqual(Object.keys(AMENITY_IDS), Object.keys(AMENITIES));
  for (const [name, amenity] of Object.entries(AMENITIES)) {
    assert.equal(AMENITY_IDS[name], amenity.id);
    assert.equal(typeof amenity.id, "string");
    assert.ok(amenity.label && amenity.description);
  }
  assert.equal(AMENITY_IDS.pool, "7");
  assert.match(AMENITIES.pool.description, /shared/);
  assert.equal(AMENITY_IDS.waterfront, "Tag:686");
  assert.deepEqual(EXTRA_SEARCH_FILTER_PROPERTIES.hostLanguages.items.enum, [...HOST_LANGUAGES]);
});

test("explicit bounds validate as a complete finite box and support the antimeridian", () => {
  assert.equal(getExplicitBounds({}), null);
  assert.deepEqual(getExplicitBounds({ ne_lat: 20, sw_lat: 10, ne_lng: -170, sw_lng: 170 }), {
    ne_lat: "20", sw_lat: "10", ne_lng: "-170", sw_lng: "170",
  });
  for (const box of [
    { ne_lat: 20 },
    { ne_lat: 10, sw_lat: 20, ne_lng: 30, sw_lng: 10 },
    { ne_lat: Infinity, sw_lat: 0, ne_lng: 30, sw_lng: 10 },
    { ne_lat: 91, sw_lat: 0, ne_lng: 30, sw_lng: 10 },
    { ne_lat: 20, sw_lat: 0, ne_lng: 181, sw_lng: 10 },
    { ne_lat: "20", sw_lat: 0, ne_lng: 30, sw_lng: 10 },
    { ne_lat: 20, sw_lat: null, ne_lng: 30, sw_lng: 10 },
  ]) {
    assert.throws(() => getExplicitBounds(box));
    assert.throws(() => validateSearchBase({ location: "Paris", ...box }));
  }
  assert.equal(BOUNDING_BOX_PROPERTIES.ne_lat.maximum, 90);
  assert.equal(BOUNDING_BOX_PROPERTIES.sw_lng.minimum, -180);
});

test("amenity relaxation reports only requested numeric filters actually relaxed", () => {
  const match = describeAmenityMatch({ listingParamOverrides: { relaxedAmenityIds: [7, "296", 686, 999] } }, ["wifi", "pool", "step_free_shower", "waterfront", "wifi"]);
  assert.deepEqual(match.requested, ["wifi", "pool", "step_free_shower", "waterfront"]);
  assert.deepEqual(match.relaxed, ["pool", "step_free_shower"]);
  assert.deepEqual(match.notReportedRelaxed, ["wifi", "waterfront"]);
  assert.equal(match.status, "reported");
  assert.match(match.note, /does not verify/);
});

test("absent or malformed relaxation data never asserts verified amenities", () => {
  assert.equal(describeAmenityMatch({}, []), undefined);
  const absent = describeAmenityMatch({}, ["pool"]);
  assert.equal(absent.status, "not_reported");
  assert.deepEqual(absent.relaxed, []);
  assert.deepEqual(absent.notReportedRelaxed, ["pool"]);
  const empty = describeAmenityMatch({ listingParamOverrides: { relaxedAmenityIds: [] } }, ["pool"]);
  assert.equal(empty.status, "reported");
  for (const signal of ["7", {}, [null], [7, "invalid"]]) {
    const malformed = describeAmenityMatch({ listingParamOverrides: { relaxedAmenityIds: signal } }, ["pool"]);
    assert.equal(malformed.status, "invalid");
    assert.match(malformed.note, /does not verify/);
  }
  assert.deepEqual(describeAmenityMatch({ listingParamOverrides: { relaxedAmenityIds: [7, null] } }, ["pool"]).relaxed, ["pool"]);
});

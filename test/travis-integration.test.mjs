import test from "node:test";
import assert from "node:assert/strict";
import {
  findPdpPresentation, findNodeLocation, findBookingPrefetchData,
  extractPriceBreakdown, recoverLocationSection
} from "../dist/util.js";
import { extractListing, listingSections, normalizeListingInput } from "../dist/listing.js";
import { recoverListingDetails } from "../dist/listing-recovery.js";
import { compactEnrichedSearchResult, compactSearchOutput } from "../dist/search-output.js";

const encoded = id => Buffer.from(`DemandStayListing:${id}`).toString("base64");
const entry = (id, pdp = {}, extra = {}, sections = [], metadata = {}) => ["ListingQuery", {
  data: {
    node: { ...(id ? { id: encoded(id) } : {}), pdpPresentation: pdp, ...extra },
    presentation: { stayProductDetailPage: { sections: { sections, metadata } } }
  }
}];

test("requested listing takes precedence over ID-less and neighbouring PDP/location nodes", () => {
  const data = { niobeClientData: [
    entry(null, { title: "Unknown" }, { location: { coordinate: { latitude: 1, longitude: 2 } } }),
    entry("999", { title: "Neighbour" }, { location: { coordinate: { latitude: 3, longitude: 4 } } }),
    entry("123", { title: "Requested" }, { location: { coordinate: { latitude: 5, longitude: 6 } } })
  ] };
  assert.equal(findPdpPresentation(data, "123").title, "Requested");
  assert.equal(findNodeLocation(data, "123").coordinate.latitude, 5);
  assert.equal(findPdpPresentation(data, "456").title, "Unknown");
  const withoutFallback = { niobeClientData: data.niobeClientData.slice(1) };
  assert.equal(findPdpPresentation(withoutFallback, "456"), null);
  assert.equal(findNodeLocation(withoutFallback, "456"), null);
});

test("a different GraphQL entity or malformed explicit ID cannot impersonate a listing", () => {
  const data = { niobeClientData: [entry("123", { title: "Wrong entity" })] };
  data.niobeClientData[0][1].data.node.id = Buffer.from("User:123").toString("base64");
  assert.equal(findPdpPresentation(data, "123"), null);
  data.niobeClientData[0][1].data.node.id = "not-an-id";
  assert.equal(findPdpPresentation(data, "123"), null);
});

test("section data and cancellation options also select the requested listing first", () => {
  const policy = name => ({ bookingPrefetchData: { cancellationPolicies: [{ localizedCancellationPolicyName: name }] } });
  const section = title => [{ sectionId: "TITLE_DEFAULT", section: { title } }];
  const data = { niobeClientData: [
    entry(null, {}, {}, section("Unknown"), policy("Unknown")),
    entry("999", {}, {}, section("Neighbour"), policy("Neighbour")),
    entry("123", {}, {}, section("Requested"), policy("Flexible"))
  ] };
  assert.equal(listingSections(data, "123")[0].section.title, "Requested");
  assert.equal(findBookingPrefetchData(data, "123").cancellationPolicies[0].localizedCancellationPolicyName, "Flexible");
  const target = data.niobeClientData[2][1].data;
  delete target.node.id;
  target.presentation.stayProductDetailPage.sections.metadata.listingId = "123";
  assert.equal(listingSections(data, "123")[0].section.title, "Requested");
});

test("structured listing adds tours and current highlights without changing existing booking or host contracts", () => {
  const pdp = {
    title: "Requested home", personCapacity: 4,
    descriptions: { longDescriptionHtml: { content: { localizedString: "Sunny<br>Home" } } },
    highlights: [{ headline: { localizedContent: "Self check-in" }, body: { text: "Keypad" } }],
    location: { title: "Approximate location", isExactLocation: false },
    hostInfo: { passportData: { name: "Sam", isSuperhost: false }, stats: [{ label: "Reviews", value: 24 }] },
    amenities: { seeAllAmenitiesGroups: [null, { title: "Broken", amenities: "invalid" }, { title: "Kitchen", amenities: [{ title: "Oven", available: false }] }] },
    mediaTour: { name: "Photo tour", stops: [{ name: "Bedroom", description: { descriptions: [{ text: "King bed" }] }, items: [
      { image: { uri: "https://example.com/bed.jpg", caption: { user: { localizedString: "Main bedroom" } }, assetMetadata: { ignored: true } } }
    ] }] },
    sleepingArrangements: { name: "Where you'll sleep", stops: [{ name: "Bedroom", description: { descriptions: [{ text: "King bed" }] } }] },
    bathroomsTour: { name: "Bathroom", stops: [{ name: "Bathroom 1", description: { descriptions: [{ text: "Shower" }] } }] }
  };
  const rawSections = [
    { sectionId: "LOCATION_DEFAULT", section: { subtitle: "Near the beach" } },
    { sectionId: "REVIEWS_DEFAULT", section: { overallRating: 4.9, overallCount: 42, isGuestFavorite: false,
      ratings: [{ categoryType: "CLEANLINESS", localizedRating: "4.9", loggingContext: { ignored: true } }],
      reviews: [{ comments: "Huge raw review history must not be copied" }] } },
    { sectionId: "POLICIES_DEFAULT", section: { houseRulesTitle: "House rules", houseRules: [{ title: "No smoking", subtitle: "Inside" }] } }
  ];
  const data = { niobeClientData: [
    entry("999", { title: "Neighbour home" }, { location: { coordinate: { latitude: 1, longitude: 2 } } }),
    entry("123", pdp, { propertyType: "APARTMENT", location: { coordinate: { latitude: 45, longitude: -121 } } }, rawSections,
      { bookingPrefetchData: { cancellationPolicies: [{ localizedCancellationPolicyName: "Flexible", cancellationPolicyPriceType: "TIERED_PRICING_FLEXIBLE" }] } })
  ] };
  const listing = extractListing(data, "", normalizeListingInput({ id: "123", checkin: "2027-01-01", checkout: "2027-01-03" }));
  assert.equal(listing.title, "Requested home");
  assert.equal(listing.description, "Sunny\nHome");
  assert.equal(listing.buildingType, "apartment");
  assert.deepEqual(listing.highlights, [{ title: "Self check-in", subtitle: "Keypad" }]);
  assert.deepEqual(listing.location, { title: "Approximate location", isExactLocation: false, subtitle: "Near the beach", lat: 45, lng: -121 });
  assert.equal(listing.host.passportData.name, "Sam");
  assert.equal(listing.host.passportData.isSuperhost, false);
  assert.deepEqual(listing.host.passportData.stats, [{ label: "Reviews", value: "24" }]);
  assert.equal(listing.amenities[0].amenities[0].available, false);
  assert.equal(listing.ratings.overallCount, 42);
  assert.equal(listing.ratings.isGuestFavorite, false);
  assert.equal(listing.houseRules.houseRules[0].subtitle, "Inside");
  assert.equal(listing.photos[0].caption, "Main bedroom");
  assert.deepEqual(listing.photoTour.stops[0].amenities, ["King bed"]);
  assert.deepEqual(listing.sleepingArrangementsTour.stops[0].amenities, ["King bed"]);
  assert.deepEqual(listing.bathroomsTour.stops[0].amenities, ["Shower"]);
  assert.equal(listing.cancellationPolicies[0].name, "Flexible");
  assert.equal(listing.booking.quoteStatus, "not_requested");
  assert.equal(listing.booking.available, null);
  assert.equal(listing.booking.pricing, null);
  assert.equal(listing.booking.datesVerified, false);
  assert.equal(listing.coverage.fullReviewHistoryIncluded, false);
  assert.doesNotMatch(JSON.stringify(listing), /assetMetadata|loggingContext|Huge raw review/);
});

test("legacy details recovery preserves partial source fields and adds only bounded projections", () => {
  const pdp = {
    descriptions: { longDescriptionHtml: { localizedString: "Recovered description" } },
    highlights: [{ headline: "Pool", body: "Shared outdoor pool" }],
    hostInfo: { passportData: { name: "Pat", isSuperhost: true } },
    rules: { groupItems: [{ title: { localizedString: "During your stay" }, items: [
      { title: { localizedString: "No parties" }, description: { localizedString: "Quiet hours after 10 pm" } }
    ] }] },
    mediaTour: { stops: [{ name: "Living room", items: [{ image: { uri: "https://example.com/a.jpg", caption: { user: { localizedString: "Sofa" } } } }] }] }
  };
  const data = { niobeClientData: [entry("123", pdp, { location: { coordinate: { latitude: 10, longitude: 20 } } })] };
  const details = [
    { id: "LOCATION_DEFAULT", title: "Area", isExactLocation: false, subtitle: "Walking distance" },
    { id: "DESCRIPTION_DEFAULT", htmlDescription: { title: "About this home" } },
    { id: "HIGHLIGHTS_DEFAULT", title: "Reasons to stay" },
    { id: "POLICIES_DEFAULT", title: "Things to know" }
  ];
  const before = structuredClone(details);
  const recovered = recoverListingDetails(data, details, "123");
  const byId = id => recovered.find(section => section.id === id);
  assert.deepEqual(byId("LOCATION_DEFAULT"), { ...details[0], lat: 10, lng: 20 });
  assert.deepEqual(byId("DESCRIPTION_DEFAULT").htmlDescription, { title: "About this home", htmlText: "Recovered description" });
  assert.equal(byId("HIGHLIGHTS_DEFAULT").title, "Reasons to stay");
  assert.match(byId("HIGHLIGHTS_DEFAULT").highlights, /Pool: Shared outdoor pool/);
  assert.equal(byId("POLICIES_DEFAULT").title, "Things to know");
  assert.match(byId("POLICIES_DEFAULT").houseRulesSections, /No parties: Quiet hours after 10 pm/);
  assert.equal(byId("HOST").name, "Pat");
  assert.ok(byId("PHOTO_TOUR"));
  assert.doesNotMatch(JSON.stringify(recovered), /https:\/\/example.com|assetMetadata/);
  assert.deepEqual(details, before, "input must not be mutated");
  assert.deepEqual(recoverListingDetails(data, recovered, "123"), recovered, "recovery must be idempotent");
});

test("valid source coordinates win and recovered coordinates preserve source metadata", () => {
  const valid = [{ id: "LOCATION_DEFAULT", title: "Area", lat: 1, lng: 2 }];
  assert.deepEqual(recoverLocationSection(valid, { lat: 10, lng: 20 }), valid);
  const partial = [{ id: "LOCATION_DEFAULT", title: "Area", lat: NaN, lng: 2, isExactLocation: false }];
  assert.deepEqual(recoverLocationSection(partial, { lat: 10, lng: 20 }), [{ id: "LOCATION_DEFAULT", title: "Area", lat: 10, lng: 20, isExactLocation: false }]);
});

test("compaction preserves enriched dated pricing, unknowns, numeric ratings, links and filter context", () => {
  const raw = {
    id: "123", url: "https://www.airbnb.com/rooms/123?check_in=2027-01-02&check_out=2027-01-04&adults=2&currency=EUR",
    demandStayListing: { id: encoded("123"), description: { name: { localizedStringWithTranslationPreference: "Home" } } },
    structuredContent: { primaryLine: "2 bedrooms, 3 beds" },
    structuredDisplayPrice: { primaryLine: { accessibilityLabel: "€250 for 2 nights" } },
    avgRatingA11yLabel: "4.91 out of 5, 30 reviews", rating: 4.91, reviewCount: 30,
    pricing: { currency: "EUR", requestedCurrency: "EUR", currencyMatchesRequest: true, checkin: "2027-01-02", checkout: "2027-01-04", datesSource: "quote", stayTotal: 250, averageNightly: 125, taxesIncluded: null, feesIncluded: null, isApproximate: true },
    availability: { matchType: "partial_stay", requestedCheckin: "2027-01-01", requestedCheckout: "2027-01-05", matchesRequestedDates: false },
    amenityMatch: { status: "relaxed", relaxed: ["pool"], notReportedRelaxed: ["wifi"] },
    priceBreakdown: { lineItems: [{ description: "Offer", price: "-€10", type: "discount" }], note: "Before taxes" },
    futureEnrichment: { verified: false, missing: null }
  };
  const output = { searchResults: [raw], paginationInfo: { nextPageCursor: "cursor" },
    availabilityFilter: { excluded: 3, partialStayResults: 1 }, totalPriceFilter: { maxTotalPrice: 300, currency: "EUR" },
    amenityFilter: { requested: ["pool", "wifi"], appliedBy: "airbnb" }, sorting: { by: "total_price" } };
  const before = structuredClone(output);
  const compact = compactSearchOutput(output, "https://www.airbnb.com");
  const row = compact.searchResults[0];
  for (const key of ["id", "url", "rating", "reviewCount", "pricing", "availability", "amenityMatch", "priceBreakdown", "futureEnrichment"]) {
    assert.deepEqual(row[key], raw[key], key);
  }
  for (const key of Object.keys(output).filter(key => key !== "searchResults")) assert.deepEqual(compact[key], output[key], key);
  assert.equal(row.ratingLabel, raw.avgRatingA11yLabel);
  assert.equal(row.name, "Home");
  assert.equal(row.layout, "2 bedrooms, 3 beds");
  assert.ok(!("demandStayListing" in row));
  assert.ok(!("structuredDisplayPrice" in row));
  assert.deepEqual(output, before);
  assert.equal(compactEnrichedSearchResult({ ...raw, rating: null, reviewCount: null }, "https://www.airbnb.com").rating, null);
});

test("structured discounts retain their sign and the before-taxes qualification", () => {
  const price = extractPriceBreakdown({ structuredDisplayPrice: { explanationData: { priceDetails: [{ items: [
    { __typename: "DiscountedExplanationLineItem", description: "Weekly discount", priceString: "-$50" },
    { __typename: "HighlightExplanationLineItem", description: "Total", priceString: "$450", accessibilityLabel: "$450 total before taxes" }
  ] }] } } });
  assert.deepEqual(price.lineItems[0], { description: "Weekly discount", price: "-$50", type: "discount" });
  assert.equal(price.lineItems[1].type, "total");
  assert.equal(price.note, "$450 total before taxes");
});

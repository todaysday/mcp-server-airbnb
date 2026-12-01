import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { cases: prices } = JSON.parse(readFileSync(new URL("./test/fixtures/pricing.json", import.meta.url), "utf8"));
const encoded = id => Buffer.from(`DemandStayListing:${id}`).toString("base64");
const origin = "https://www.airbnb.com";
const searchPath = "/s/Boston--MA/homes";
const dates = { checkin: "2026-12-01", checkout: "2026-12-04" };
const bounds = { ne_lat: 43, ne_lng: -70, sw_lat: 41, sw_lng: -72 };

function card(id, { total = 480, rating = 4.9, relaxed = [], overrideDates } = {}) {
  // Price shape comes from Gerin's captured fixture; identifiers and review/
  // filter metadata here are synthetic and never identify a real listing.
  const result = structuredClone(prices.usd.row);
  result.demandStayListing = {
    id: encoded(id),
    description: { name: { localizedStringWithTranslationPreference: `Fixture home ${id}` } },
    location: { coordinate: { latitude: 42.35, longitude: -71.06 } },
  };
  result.title = `Home ${id}`;
  result.badges = [{ text: "Guest favorite", loggingContext: { badgeType: "SUPERHOST" } }];
  result.avgRatingA11yLabel = `${rating} out of 5 average rating, 42 reviews`;
  result.avgRatingLocalized = `${rating} (42)`;
  result.structuredContent = { primaryLine: [{ body: "2 bedrooms" }, { body: "3 beds" }] };
  result.contextualPictures = Array.from({ length: 8 }, (_, index) => ({
    picture: `https://a0.muscache.com/im/pictures/fixture-${id}-${index}.jpg`,
    caption: index === 0 ? `Cover ${id}` : null,
  }));
  result.listingParamOverrides = { relaxedAmenityIds: relaxed, ...overrideDates };
  if (total !== 480) {
    result.structuredDisplayPrice.primaryLine.price = `$${total}`;
    result.structuredDisplayPrice.primaryLine.accessibilityLabel = `$${total} for 3 nights`;
    const line = result.structuredDisplayPrice.explanationData.priceDetails[0].items[0];
    line.description = `3 nights x $${(total / 3).toFixed(2)}`;
    line.priceString = `$${total.toFixed(2)}`;
  }
  return result;
}

function searchHtml(rows, cursors = []) {
  const clientData = { niobeClientData: [
    ["UnrelatedQuery", { data: { presentation: { navigation: {} } } }],
    ["StaysSearch", { data: { presentation: { staysSearch: { results: {
      searchResults: rows, paginationInfo: { pageCursors: cursors },
    } } } } }],
  ] };
  const metadata = { root: [["BootstrapDataToken", { serverDeterminedCurrency: "USD" }]] };
  return `<!doctype html><html><body><script id="data-injector-instances" type="application/json">${JSON.stringify(metadata)}</script><script id="data-deferred-state-0" type="application/json">${JSON.stringify(clientData)}</script></body></html>`;
}

const robotsRoute = { origin, pathname: "/robots.txt", body: "User-agent: *\nAllow: /\n" };
const pageRoute = (body, cursor = null) => ({ origin, pathname: searchPath, query: { cursor }, body });

async function startServer(t, routes, env = {}) {
  const directory = mkdtempSync(join(tmpdir(), "airbnb-community-mcp-"));
  const fixture = join(directory, "routes.json");
  const requestLog = join(directory, "requests.jsonl");
  writeFileSync(fixture, JSON.stringify({ routes }));
  let stderr = "";
  const client = new Client({ name: "community-mcp-test", version: "1.0.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", fileURLToPath(new URL("./test/support/register-fetch-fixtures.mjs", import.meta.url)), fileURLToPath(new URL("./dist/index.js", import.meta.url))],
    env: { MCP_TEST_FETCH_FIXTURE: fixture, MCP_TEST_FETCH_LOG: requestLog, ...env },
    stderr: "pipe",
  });
  t.after(async () => {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const connecting = client.connect(transport);
  transport.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-16000); });
  await connecting;
  return {
    client,
    requests: () => existsSync(requestLog) ? readFileSync(requestLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [],
    async search(args) {
      const reply = await client.callTool({ name: "airbnb_search", arguments: args });
      assert.equal(reply.isError, false, `${reply.content?.[0]?.text}\n${stderr}`);
      return JSON.parse(reply.content[0].text);
    },
  };
}

test("MCP startup, discovery and all invalid arguments make zero network requests with defaults", async t => {
  const server = await startServer(t, []);
  const { tools } = await server.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["airbnb_list_amenities", "airbnb_listing_details", "airbnb_listing_reviews", "airbnb_search"]);
  const schema = tools.find(tool => tool.name === "airbnb_search").inputSchema;
  for (const field of ["compact", "privateBathroom", "instantBook", "guestFavorite", "luxe", "superhost", "hostLanguages", "ne_lat", "ne_lng", "sw_lat", "sw_lng"]) {
    assert.ok(schema.properties[field], `Missing discovery field ${field}`);
  }
  const catalogReply = await server.client.callTool({ name: "airbnb_list_amenities" });
  assert.equal(catalogReply.isError, false);
  const catalog = JSON.parse(catalogReply.content[0].text);
  assert.deepEqual(catalog.amenities.map(item => item.name).sort(), [...schema.properties.amenities.items.enum].sort());
  assert.ok(catalog.amenities.some(item => item.name === "waterfront"));
  const badSearches = [
    {}, { location: " " }, { adults: 0 }, { adults: "2" }, { minPrice: -1 },
    { minPrice: 200, maxPrice: 100 }, { checkin: dates.checkin },
    { checkin: "2027-02-29", checkout: "2027-03-03" }, { currency: "usd" },
    { minBedrooms: 1.5 }, { amenities: ["not-an-amenity"] }, { hostLanguages: ["EN"] },
    { compact: "false" }, { privateBathroom: 1 }, { ignoreRobotsText: "true" },
    { ne_lat: 42 }, { ...bounds, ne_lat: 91 }, { ...bounds, ne_lat: 0 },
    { minRating: 6 }, { maxPages: 2 }, { sortOrder: "asc" }, { maxTotalPrice: 500 },
  ];
  for (const input of badSearches) {
    const args = Object.keys(input).length ? { location: "Boston, MA", ...input } : {};
    await assert.rejects(server.client.callTool({ name: "airbnb_search", arguments: args }), error => error.code === -32602, JSON.stringify(input));
  }
  for (const args of [{ id: "invalid" }, { id: "123", checkin: dates.checkin }, { id: "123", ignoreRobotsText: "false" }]) {
    await assert.rejects(server.client.callTool({ name: "airbnb_listing_details", arguments: args }), error => error.code === -32602);
  }
  for (const args of [{ id: "invalid" }, { id: "123", limit: 0 }, { id: "123", ignoreRobotsText: "false" }]) {
    await assert.rejects(server.client.callTool({ name: "airbnb_listing_reviews", arguments: args }), error => error.code === -32602);
  }
  await assert.rejects(server.client.callTool({ name: "airbnb_list_amenities", arguments: { location: "Boston" } }), error => error.code === -32602);
  await assert.rejects(server.client.callTool({ name: "unknown_tool", arguments: {} }), error => error.code === -32601);
  assert.deepEqual(server.requests(), []);
});

test("MCP combines Gerin prices/filters/pagination with Travis compact output and amenity relaxation", async t => {
  const first = searchHtml([
    { demandStayListing: { id: "not-a-listing-id" } },
    card("101", { relaxed: [7] }),
    card("102", { rating: 4.2 }),
    card("103", { total: 900 }),
    card("104", { overrideDates: { checkin: "2026-12-10", checkout: "2026-12-13" } }),
  ], ["first", "next"]);
  const second = searchHtml([card("105", { total: 300, relaxed: [4] }), card("101", { relaxed: [7] })], ["first", "next"]);
  const server = await startServer(t, [robotsRoute, pageRoute(first), pageRoute(second, "next")], {
    AIRBNB_MIN_REQUEST_INTERVAL_MS: "0", AIRBNB_MAX_RETRIES: "0",
  });
  const result = await server.search({
    location: "Boston, MA", ...dates, ...bounds, currency: "USD", adults: 2,
    amenities: ["wifi", "pool", "waterfront"], hostLanguages: ["en", "fr"],
    privateBathroom: true, instantBook: true, guestFavorite: true, luxe: true, superhost: true,
    buildingType: "hotel", minRating: 4.5, maxTotalPrice: 500,
    targetResults: 2, maxPages: 2, sortBy: "total_price",
  });
  assert.deepEqual(result.searchResults.map(row => row.id), ["105", "101"]);
  assert.deepEqual(result.searchResults.map(row => row.pricing.stayTotal), [300, 480]);
  assert.equal(result.autoPagination.pagesFetched, 2);
  assert.equal(result.autoPagination.duplicatesRemoved, 1);
  assert.equal(result.autoPagination.targetReached, true);
  assert.equal(result.ratingFilter.excludedResults, 1);
  assert.equal(result.totalPriceFilter.overBudgetExcluded, 1);
  assert.equal(result.availabilityFilter.excludedResults, 1);
  assert.equal(result.sorting.sortBy, "total_price");
  assert.equal(result.parseDiagnostics.skippedMalformedListings, 1);
  for (const row of result.searchResults) {
    assert.equal(row.demandStayListing, undefined);
    assert.equal(row.structuredDisplayPrice, undefined);
    assert.equal(row.name, `Fixture home ${row.id}`);
    assert.equal(row.badgeType, "SUPERHOST");
    assert.equal(row.badges, "Guest favorite");
    assert.equal(row.rating, 4.9);
    assert.equal(row.reviewCount, 42);
    assert.equal(row.pricing.currency, "USD");
    assert.equal(row.pricing.datesMatchPrice, true);
    assert.equal(row.pricing.checkin, dates.checkin);
    assert.equal(row.pricing.checkout, dates.checkout);
    assert.equal(row.availability.matchType, "exact_dates");
    assert.equal(row.priceBreakdown.lineItems.length, 1);
    assert.equal(row.photos.length, 6);
    assert.deepEqual(row.photos[0], { url: `https://a0.muscache.com/im/pictures/fixture-${row.id}-0.jpg`, caption: `Cover ${row.id}` });
    assert.equal(row.photoCount, undefined, "card previews do not establish the full gallery count");
    assert.equal(row.amenityMatch.status, "reported");
    assert.deepEqual(row.amenityMatch.requested, ["wifi", "pool", "waterfront"]);
    assert.deepEqual(row.amenityMatch.relaxed, row.id === "101" ? ["pool"] : ["wifi"]);
    assert.match(row.amenityMatch.note, /does not verify/);
    const link = new URL(row.url);
    assert.equal(link.searchParams.get("check_in"), dates.checkin);
    assert.equal(link.searchParams.get("check_out"), dates.checkout);
    assert.equal(link.searchParams.get("adults"), "2");
    assert.equal(link.searchParams.get("currency"), "USD");
  }
  // The original precise subtotal survives display rounding and compaction.
  assert.equal(result.searchResults[1].pricing.baseNightlyRate, 159.97);
  assert.equal(result.searchResults[1].pricing.breakdown[0].amount, 479.91);
  const requests = server.requests().map(request => new URL(request.url));
  assert.deepEqual(requests.map(url => url.pathname), ["/robots.txt", searchPath, searchPath]);
  for (const url of requests.slice(1)) {
    assert.deepEqual(url.searchParams.getAll("kg_and_tags[]"), ["Tag:686", "Tag:9613"]);
    assert.deepEqual(url.searchParams.getAll("amenities[]"), ["4", "7"]);
    assert.deepEqual(url.searchParams.getAll("host_languages[]"), ["en", "fr"]);
    assert.equal(url.searchParams.get("bathroom_privacy[]"), "ENSUITE");
    assert.equal(url.searchParams.get("ib"), "true");
    assert.equal(url.searchParams.get("guest_favorite"), "true");
    assert.equal(url.searchParams.get("tier_ids[]"), "2");
    assert.equal(url.searchParams.get("superhost"), "true");
    for (const [name, value] of Object.entries(bounds)) assert.equal(url.searchParams.get(name), String(value));
  }
  assert.equal(requests[2].searchParams.get("cursor"), "next");
});

test("MCP compact=false retains UI containers and explicit antimeridian bounds skip geocoding", async t => {
  const server = await startServer(t, [robotsRoute, pageRoute(searchHtml([card("101", { relaxed: [7] })]))], {
    AIRBNB_MIN_REQUEST_INTERVAL_MS: "0", AIRBNB_MAX_RETRIES: "0",
  });
  const explicit = { ne_lat: 20, sw_lat: -20, ne_lng: -170, sw_lng: 170 };
  const result = await server.search({ location: "Boston, MA", ...dates, ...explicit, placeId: "fixture-place", compact: false, amenities: ["pool"] });
  const row = result.searchResults[0];
  assert.ok(row.demandStayListing.description.name);
  assert.equal(row.structuredDisplayPrice.primaryLine.accessibilityLabel, "$480 for 3 nights");
  assert.ok(row.structuredContent.primaryLine);
  assert.equal(row.pricing.stayTotal, 480);
  assert.equal(row.pricing.datesMatchPrice, true);
  assert.equal(row.badgeType, "SUPERHOST");
  assert.equal(row.photos.length, 6);
  assert.deepEqual(row.photos[0], { url: "https://a0.muscache.com/im/pictures/fixture-101-0.jpg", caption: "Cover 101" });
  assert.equal(row.photoCount, undefined);
  assert.deepEqual(row.amenityMatch.relaxed, ["pool"]);
  const requests = server.requests().map(request => new URL(request.url));
  assert.deepEqual(requests.map(url => url.pathname), ["/robots.txt", searchPath]);
  const url = requests[1];
  assert.equal(url.searchParams.get("place_id"), "fixture-place");
  for (const [name, value] of Object.entries(explicit)) assert.equal(url.searchParams.get(name), String(value));
});

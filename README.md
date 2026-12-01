# Airbnb MCP — community integration

Public community fork maintained under [`todaysday/mcp-server-airbnb`](https://github.com/todaysday/mcp-server-airbnb), based on **Gerin** and integrating useful work from **Travis**, **sansomsocute**, **gilby125**, **danielk-am**, and **elSam22**, **scm007**, and the review contributors listed below. Original project: [OpenBnB](https://github.com/openbnb-org/mcp-server-airbnb). See [UPSTREAM.md](UPSTREAM.md) for pinned sources, attribution, adaptations, and deferred changes.

The server exposes Airbnb search and public listing details to MCP clients. It combines numeric prices and explicit quote dates with richer listing extraction, compact responses, additional filters, and bounded regional requests. It does not make reservations.

## Install this fork

Requires **Node.js 22 or newer** and npm. Install from this repository to get the combined implementation:

```bash
git clone https://github.com/todaysday/mcp-server-airbnb.git
cd mcp-server-airbnb
npm ci
npm test
```

`npm ci` builds `dist/`. The package name is `@todaysday/mcp-server-airbnb`; no npm publication is implied. Installing the original `@openbnb/mcp-server-airbnb` package will not install this fork.

Use the absolute path to the built entry point in any MCP client that supports stdio:

```json
{
  "mcpServers": {
    "airbnb": {
      "command": "node",
      "args": ["/absolute/path/mcp-server-airbnb/dist/index.js"],
      "env": {
        "AIRBNB_BASE_URL": "https://www.airbnb.com"
      }
    }
  }
}
```

If a desktop application cannot find Node, replace `node` with its absolute executable path. After pulling updates, run `npm ci` and reconnect the MCP server. Logs go to stderr; stdout carries only MCP messages.

## Optional HTTP and Docker

For clients that support Streamable HTTP with a custom `Authorization: Bearer …` header, set `MCP_TRANSPORT=http`. A token is required: `MCP_AUTH_TOKEN` must contain 32–512 printable characters without whitespace. Generate it locally, keep it outside the repository, and provide the same value to your MCP client.

```bash
export MCP_TRANSPORT=http
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
node dist/index.js
```

The listener defaults to `127.0.0.1:3000`; MCP uses **POST `/mcp`** and health checks use **GET `/healthz`**. This mode uses a static Bearer token; it does not provide OAuth discovery or client registration.

| HTTP setting | Default and purpose |
| --- | --- |
| `MCP_HTTP_HOST` | `127.0.0.1`; use `0.0.0.0` explicitly inside a container. |
| `PORT` | `3000`, a whole port number 1–65535. |
| `MCP_ALLOWED_HOSTS` | Comma-separated expected hostnames, optionally including ports. Required for a non-loopback bind. |
| `MCP_ALLOWED_ORIGINS` | Comma-separated exact HTTP(S) origins for browser clients. Absent Origin is accepted; unexpected origins are rejected. |

Requests have a 1 MiB body cap, a 10-second body-read deadline and a bounded active-request count. Search and quote calls share the same provider pacing across HTTP requests. Stop signals close the listener and transports.

The Docker image runs as a non-root user and keeps stdio as its default. `docker-compose.yml` opts into HTTP on the private Docker network and does **not** publish a host port. Set the token and allowed hosts in your deployment environment; configure your reverse proxy to use the `/mcp` endpoint and TLS. Environment/credential files are excluded from the Docker build context.

## What is included

| Area | Combined behavior |
| --- | --- |
| Search prices | Numeric stay total, exact nightly subtotal where supplied, average total per night, currency and explicit quote dates. Keeps source labels, discounts and tax/fee uncertainty. |
| Dated listing quote | Optional live lookup for the requested dates, guests and currency; checks the returned listing and date evidence before reporting availability. |
| Listing information | Description, occupancy, beds/baths, available and unavailable amenities, host/Superhost information, coordinates, rules, cancellation summaries, photos and room tours. |
| Search filters | Room/building type, bedroom/bed/bath minimums, amenities and accessibility, ensuite bathroom, Instant Book, Guest Favorite, Luxe, Superhost and host languages. |
| Local filters | Minimum numeric rating, review count and maximum quoted stay total. Unknown or mismatched price/currency evidence cannot pass a total budget. |
| Search coverage | Optional pagination, shorter-stay discovery and local sorting; coverage, exclusions and continuation remain visible. |
| Compact output | Default compact cards preserve numeric prices, dates, guest-specific links, availability, ratings and diagnostics. `compact: false` keeps the original UI containers. |
| Regional requests | Validated Airbnb regional handoffs and redirects, per-origin robots checks, shared pacing, bounded 429/503 retries and deadlines through response bodies. |
| Search photos | Up to six supplied photos and captions per card; preview length is never presented as the full gallery count. |
| Reviews | Optional one-page public reviews tool with dynamic operation discovery, bounded pagination and explicit errors. |
| Deployment | Stdio by default; optional authenticated Streamable HTTP and a private Docker Compose service. |
| Location | Explicit bounding box, place ID, or cached Photon geocoding with throttled Nominatim fallback. Provider relevance is preserved. |

## Tools

### `airbnb_search`

`location` is required. Example:

```json
{
  "location": "Cebu, Philippines",
  "checkin": "2027-02-01",
  "checkout": "2027-02-28",
  "adults": 2,
  "currency": "USD",
  "amenities": ["wifi", "washer", "pool"],
  "propertyType": "entire_home",
  "minRating": 4.7,
  "minReviewCount": 10,
  "maxTotalPrice": 1500,
  "targetResults": 20,
  "maxPages": 3,
  "sortBy": "total_price"
}
```

| Parameters | Meaning |
| --- | --- |
| `location`, `placeId` | Location text and optional Google Maps place ID. A place ID avoids third-party geocoding. |
| `ne_lat`, `ne_lng`, `sw_lat`, `sw_lng` | Optional explicit numeric bounds. Supply all four; latitude ±90, longitude ±180, north at least south. Antimeridian crossing is allowed. Avoids geocoding. |
| `checkin`, `checkout` | Paired valid `YYYY-MM-DD` dates; checkout is after check-in. |
| `adults`, `children`, `infants`, `pets` | Whole counts; at least one adult, other counts nonnegative. Defaults: 1, 0, 0, 0. |
| `currency` | Three-letter uppercase code. The response reports the currency actually supplied by Airbnb. |
| `minPrice`, `maxPrice` | Airbnb's nightly-price filters. Finite nonnegative amounts, minimum no greater than maximum. |
| `maxTotalPrice` | Local inclusive quoted-stay budget; requires `currency`. Zero is a zero budget. |
| `propertyType` | `entire_home`, `private_room`, `shared_room`, `hotel_room`. |
| `buildingType` | `house`, `apartment`, `guesthouse`, `hotel`, `cabin`, `villa`; independent of room type. |
| `minBedrooms`, `minBeds`, `minBathrooms` | Independent whole-number minimums; zero means unrestricted. |
| `amenities` | Names returned by `airbnb_list_amenities`, including accessibility options and `waterfront`. Duplicates are ignored. |
| `privateBathroom`, `instantBook`, `guestFavorite`, `luxe`, `superhost` | Optional boolean filters; false adds no restriction. |
| `hostLanguages` | Array of supported language codes, e.g. `["en", "es"]`; the tool schema lists allowed values. |
| `minRating`, `minReviewCount` | Local rating threshold 0–5 and nonnegative whole review-count threshold. Positive thresholds exclude unknown values. |
| `cursor` | Airbnb-provided continuation cursor. Use the same filters and dates. |
| `targetResults`, `maxPages` | Opt-in pagination: target 1–100, page limit 1–5 (default 3). Whole pages are retained, so the target can be exceeded. Extra pages share a 15-second budget. |
| `dateFlexibilityDays` | 0, 1, 2, 3, 7 or 14; positive flexibility requires both dates. Inspect actual quoted dates for each result. |
| `discoverPartialStays` | Default false. Retains and actively searches shorter stays within the requested window. Cannot be combined with cursor. |
| `minPartialNights`, `maxPartialSearches` | Require discovery; default 2 nights and 6 extra searches (maximum 8), with a shared 20-second discovery budget. |
| `sortBy`, `sortOrder` | Local sorting of fetched results; see below. |
| `compact` | Default true; false retains Airbnb UI-shaped fields. Both preserve enriched pricing and availability. |
| `ignoreRobotsText` | Per-request boolean override of robots.txt behavior. |

Sort fields are `recommended`, `nightly_price`, `total_price`, `rating`, `review_count`, and `nights_covered`. Price sorts default ascending; other explicit sorts default descending. `sortOrder` accepts `asc`/`desc` and requires an explicit sort other than `recommended`. Price sorts keep currencies separate, stay-total sorting compares only identical quote dates, and missing values sort last. Sorting does not search all Airbnb inventory.

Airbnb may relax requested amenities. Each result's `amenityMatch` distinguishes `requested`, explicitly `relaxed`, and `notReportedRelaxed`. **Not reported relaxed is not proof that an amenity exists.** Check the listing's amenities and access conditions.

`autoPagination`, `partialStayDiscovery`, `availabilityFilter`, `ratingFilter`, `totalPriceFilter`, and sorting metadata explain coverage and exclusions. `parseDiagnostics.skippedMalformedListings` covers the initial page only; malformed IDs are skipped without discarding the other cards.

### `airbnb_listing_details`

Supply `id` (a numeric string) or a full recognized Airbnb `/rooms/ID` URL. Short share links are not supported. URL dates, guest counts and currency are imported; explicit arguments override them.

```json
{
  "id": "53610715",
  "checkin": "2027-02-01",
  "checkout": "2027-02-04",
  "adults": 2,
  "currency": "USD"
}
```

The result includes `listingUrl`, `listingId`, `retrievedAt`, a structured `listing`, and a legacy `details` array. Recovery searches the current page's data and prefers the explicitly matching listing ID over anonymous fallbacks. It preserves partial source data, unavailable amenities (`available: false`), room tours and available review aggregates.

A request with paired dates performs a separate dated quote lookup. Inspect `listing.booking.quoteStatus`, `datesVerified`, `available`, `requestedCheckin`, `requestedCheckout`, and `pricing`. Failed or unverified lookups remain unknown; they do not mean that the listing is unavailable. Descriptive cancellation options on the page may differ from the exact terms of a dated reservation.

### `airbnb_listing_reviews` — experimental

Fetches **one page** of public reviews. Supply `id` or a supported listing URL. Options are `limit` (1–24, default 10), `offset` (0–10000, default 0), `sortingPreference` (`MOST_RECENT`, `BEST_QUALITY`, `RATING_ASC`, `RATING_DESC`), optional `query`/`tagName`, and `ignoreRobotsText`.

```json
{
  "id": "53610715",
  "limit": 10,
  "sortingPreference": "RATING_ASC",
  "query": "noise"
}
```

Returns review text, rating, creation date, language, reviewer name and host response when supplied, plus total/continuation information and source limitations. Use `nextOffset` for a subsequent explicit call. Review dates are publication dates; they do not confirm future stay availability. Unknown totals remain unknown.

The request derives current public client metadata from the listing and two narrowly selected versioned Airbnb assets. It has one overall deadline and never falls back to an old pinned API key or operation hash. Metadata changes, robots restrictions and network errors produce explicit failure results. Live review retrieval could not be verified from the build environment, so this tool is marked experimental. It does not automatically download an entire review history.

### `airbnb_list_amenities`

Takes no arguments. Returns supported names, labels and descriptions without accessing the network. Use these names in search; the catalog itself is not evidence of a listing's amenities.

## Price and availability semantics

- `pricing.stayTotal` is a quoted total, never a total reconstructed by multiplying a rounded display rate.
- `baseNightlyRate` and `averageNightlyTotal` are different quantities. The latter is the quoted total divided by quoted nights when valid.
- Date overrides and Airbnb's alternative or partial stays carry their actual check-in, check-out and night count. Do not present them as an exact match to the original request.
- Ambiguous currency symbols such as `$` do not automatically mean USD. Metadata or quote evidence determines currency; a mismatch remains visible.
- Taxes, service fees, discounts and inclusions are stated only when supplied by the source. Unknown is retained as unknown.
- Structured `priceBreakdown` adds display line items and discount/total types. It does not replace validated numeric `pricing`.
- Quotes are not cached. There is no reservation or checkout action. Availability and price can change after retrieval.

## Configuration

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `AIRBNB_BASE_URL` | `https://www.airbnb.com` | Recognized HTTPS Airbnb origin; regional handoffs are followed. External hosts, credentials and nonstandard ports are rejected. |
| `AIRBNB_MIN_REQUEST_INTERVAL_MS` | `1200` | Shared minimum delay between network request starts, 0–10000 ms. |
| `AIRBNB_MAX_RETRIES` | `2` | Maximum retries for 429/503, 0–5; bounded by the operation deadline. |
| `IGNORE_ROBOTS_TXT` | `false` | Explicit global robots override; `--ignore-robots-txt` is equivalent. |
| `DISABLE_GEOCODING` | `false` | Avoid Photon/Nominatim location lookups. Explicit bounds or a place ID also avoid them. |
| `MCP_SERVER_VERSION` | package version | Optional version string advertised during MCP initialization. |

Robots rules are loaded lazily per origin and cached for 30 minutes. A failed rules fetch does not become an unrestricted policy. `Retry-After` is respected; HTTP 403 and access challenges are returned without retry loops. Errors expose a code and, where available, HTTP status and retry delay.

A page operation has a 30-second default deadline that includes pacing, robots retrieval, redirects, retries and body reads. Dated quotes have a separate 20-second budget. A full dated details request can therefore take roughly 50 seconds; allow at least 60 seconds in the MCP client. Geocoding uses separate provider deadlines and caches only coordinates, never quotes. Nominatim starts are throttled process-wide.

## Development and verification

See [VALIDATION.md](VALIDATION.md) for the recorded integration results and live-network limitations.

```bash
npm run build             # TypeScript + manifest version sync
npm test                  # Deterministic offline tests, including MCP fixtures
npm run test:offline      # Same offline suite
npm run test:live         # One explicit live dated-listing smoke test
npm run pack              # Build an MCP bundle when the MCPB packer is available
```

The offline suite covers price/date/currency consistency, pagination, filters, partial stays, extraction, ID matching, regional robots and redirects, deadlines/retries, and full MCP requests with a test-only network fixture. The default suite does not depend on live Airbnb availability. GitHub Actions runs offline checks on Node 22 and 24; live checks are manually requested.

Live success depends on Airbnb's current public page structure, network access, robots policy and provider responses. Passing fixture tests does not establish that every deployment can retrieve a live quote. Available review aggregates are retained in listing details; the experimental reviews tool fetches only an explicitly requested page of text.

## Attribution and license

[MIT](LICENSE). Original authorship is retained. See [UPSTREAM.md](UPSTREAM.md) for exact source revisions and integration choices, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for additional license notices. This community project is not affiliated with Airbnb.

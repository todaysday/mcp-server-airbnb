# Integration validation

## Dated quote repair — 2026-12-02

The current Airbnb operation requires the `includeGalleryBookItCalendarSheetFragment` boolean. The request now supplies it, and the parser handles both `StandardBookIt` and `PropertyBookIt` responses with the same date, availability and pricing checks. These types were observed in live responses; unknown types remain unsupported.

The offline suite passed on Node 22 and Node 24. Live checks from the deployment host searched Bangkok and Paris for 2027-02-10 through 2027-02-12 and verified three dated quotes, including a `PropertyBookIt` listing, as checked with matching dates and quoted prices. This is a time-limited smoke test, not a guarantee for every listing or future Airbnb response.

Recorded **2026-12-02 (Asia/Manila)** for the community integration, package version **0.4.0**. This record describes the local combined source submitted to the repository; later GitHub Actions results are separate evidence.

| Check | Result |
| --- | --- |
| TypeScript build | Passed with TypeScript 7.0.2. |
| Full offline suite, Node 24.22.3 | **267 passed, 0 failed, 0 skipped.** |
| Full offline suite, Node 22.23.5 | **267 passed, 0 failed, 0 skipped.** |
| Package dry run | Passed; package includes runtime modules, manifest, original MIT license, third-party notice and source attribution. No npm publication was performed. |
| Production dependency audit | `npm audit --omit=dev` reported **0 vulnerabilities** at this check. |
| Whitespace validation | `git diff --check` passed. |
| Live dated-listing smoke test | **Not successful:** DNS lookup for `www.airbnb.com` failed with `getaddrinfo EAI_AGAIN` before any provider response. Live prices/availability were not verified from this environment. |
| Live public reviews | Verified on 2026-12-02 from the deployment host for three listings in Bangkok and Paris, including two pages, both rating orders, best-quality sorting, keyword and category filters, empty results and invalid input. |
| Docker image build | Not run: Docker CLI/engine unavailable in this environment. Packaging and configuration were reviewed; HTTP itself was exercised locally. |

## What the offline checks cover

- Gerin's numeric prices, quote dates, currency, availability, total budgets, room/building filters, ratings, pagination, sorting and partial stays.
- Travis extraction, explicit listing-ID preference, legacy/current section recovery, unavailable amenities, host/cancellation/media data and compact output that retains the enriched pricing contract.
- Additional filters, accessibility and waterfront mappings, amenity relaxation, geocoder ranking/cache/throttling and explicit coordinates.
- Bounded search photos and preservation of captions in compact and raw responses.
- Regional redirects/handoffs, absolute per-origin robots rules, request pacing, Retry-After, overall timeouts, stable concurrent quote origins and narrow operation-asset validation.
- Full MCP fixture calls, including default offline discovery and invalid inputs with zero outbound requests; pagination/filter/sort/compact integration uses real serialized HTML fixtures through a test-only fetch loader.
- HTTP initialization, discovery and tool calls through a real SDK client; Bearer auth, exact routing, Host/Origin checks, CORS, body-size and body-time limits, concurrent JSON-RPC IDs and shutdown.
- Reviews input validation, dynamic asset metadata, one-page request construction, rating/publication dates, pagination and truncation, unknown totals, errors without key leakage, shared time budget and stale-operation cache eviction.

## Reproduce

```bash
npm ci
npm test
npm run test:offline
npm pack --dry-run --ignore-scripts
npm audit --omit=dev
```

For an explicit live provider check from a network that can resolve and reach Airbnb:

```bash
npm run test:live
```

The live smoke test intentionally fails if a dated quote remains unknown; it does not count an unavailable network as a successful price check. The default test and CI jobs remain deterministic. Live GitHub Actions checks require manual workflow dispatch with the `live` input enabled.

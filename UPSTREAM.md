# Sources and integration decisions

This fork starts from Gerin's main branch and selectively adapts community code. Original MIT notices remain. Source revisions below identify the material reviewed; listing a source does not claim its entire branch was merged unchanged.

## Included sources

| Source | Pinned revision | Included or adapted |
| --- | --- | --- |
| [OpenBnB original](https://github.com/openbnb-org/mcp-server-airbnb) | [`d5a8f18`](https://github.com/openbnb-org/mcp-server-airbnb/commit/d5a8f18f5978b0a33dea4b3ec130c389bad845cc) | Original MCP server, tools, scraping and license. |
| [Gerin base](https://github.com/gerin98/mcp-server-airbnb) | [`1d2b334`](https://github.com/gerin98/mcp-server-airbnb/commit/1d2b334589fe6a31b4047f3c00644c7e0899d8c6) | Full base history: dated quotes, numeric prices, explicit currency/date semantics, availability, room/building filters, local rating/total-price filtering, pagination, sorting, partial stays and regression tests. |
| [Travis](https://github.com/travisw84/mcp-server-airbnb) | [`d0fcd0d`](https://github.com/travisw84/mcp-server-airbnb/commit/d0fcd0d77e9b0dc2500f66f608c7381942e04066) | ID decoding; structured discounts/price breakdown; badge types; compact search cards; PDP and coordinate recovery; occupancy, description, rules, host/Superhost, cancellation summaries, photos/room tours and review aggregates; fixture coverage; dependency baseline. |
| [sansomsocute](https://github.com/sansomsocute/mcp-server-airbnb) | [`1dd0d26`](https://github.com/sansomsocute/mcp-server-airbnb/commit/1dd0d2667b6d70fa68dae52d1495ec0691c6deca) | Extra host/booking/bathroom filters, amenity metadata, accessibility filters, waterfront routing, and disclosure of relaxed amenity IDs. |
| [gilby125](https://github.com/gilby125/mcp-server-airbnb) | [`243d363`](https://github.com/gilby125/mcp-server-airbnb/commit/243d363b7fb5b36f9a5a420b1eb5c97c5b884c10) | Regional handoff and pacing/retry concepts; preserve the first relevant Photon result rather than always preferring a larger administrative area. Reimplemented with explicit host validation and shared deadlines. |
| [Daniel](https://github.com/danielk-am/mcp-server-airbnb) | [`1157202`](https://github.com/danielk-am/mcp-server-airbnb/commit/11572024597b020e4bacaaa6a424441bb22bb988) | PDP/location recovery and absolute-URL robots lineage; optional Streamable HTTP, required Bearer auth, non-root Docker and private Compose deployment, with additional request limits and origin validation. |
| [elSam22](https://github.com/elSam22/mcp-server-airbnb) | [`c96a524`](https://github.com/elSam22/mcp-server-airbnb/commit/c96a524a5c51be216bc2cf8941ed69643e068b0d) | Input-validation and geocoding-cache ideas. Adapted without dropping Gerin-specific arguments or caching price responses. |
| [scm007](https://github.com/scm007/mcp-server-airbnb) | [`6b2d2a0`](https://github.com/scm007/mcp-server-airbnb/commit/6b2d2a03916dbb3e27603a99cba443fe38c22d45) | Bounded photo URLs in search cards; extended to retain captions without confusing previews with a full-gallery count. Existing Gerin/Travis detailed photo extraction remains. |
| [Cirilus](https://github.com/cirilus/mcp-server-airbnb) | [`6ebbd44`](https://github.com/cirilus/mcp-server-airbnb/commit/6ebbd44317c4932e4bb5c68667a26e1ac7df471a) | Single-page review shape, rating/text/date fields and bounded pagination. Fixed metadata replaced by discovery. |
| [FabioFleitas PR #31](https://github.com/openbnb-org/mcp-server-airbnb/pull/31) | `1df7afda` | Review keyword/tag filters, sort modes, reviewer and host-response fields. No unbounded fetch-all or pinned key. |
| [pyairbnb](https://github.com/johnbalvin/pyairbnb) | [`fc6f255`](https://github.com/johnbalvin/pyairbnb/commit/fc6f255fc9e6707a642f559b86b945d998a4e131) | Dynamic `asyncRequire` → `ReviewsSection` → operation hash discovery, adapted with narrow URL validation and a shared deadline. Additional MIT notice retained. |

Travis's source integrates work associated with upstream PRs #32, #35, #36, #37, #43, #44, #52, #53, #55, #56, #57, #58 and #59. The regional transport also incorporates ideas reviewed in upstream [#61](https://github.com/openbnb-org/mcp-server-airbnb/pull/61) and [#65](https://github.com/openbnb-org/mcp-server-airbnb/pull/65), including #65 head `86fd02e885e32c983edbd0ea80b3115049f3bcf8`.

## Cross-fork adaptations

1. Gerin's validated numeric `pricing`, requested/quoted dates, `availability`, numeric ratings and dated URLs remain authoritative. Travis's display breakdown and compact layout are additive.
2. Compaction runs only after page filtering, pagination, shorter-stay discovery and sorting. It preserves enrichment and coverage metadata. It cannot erase values still needed by those operations.
3. Raw price item types and amenity relaxation signals are extracted before cleaning/flattening Airbnb UI data. Malformed card IDs do not abort the whole search page.
4. PDP, section, prefetch and coordinate selection prefers an explicit matching listing ID over anonymous data, and excludes explicit neighboring IDs. Recovery merges missing fields without discarding existing titles, text, coordinates or `false` values.
5. Gerin's current amenity and building mappings are retained. Older conflicting mappings were not copied over them. Waterfront uses its category/tag parameter rather than the numeric amenities parameter.
6. The shared network client validates redirects and handoffs, checks each target origin's robots rules using absolute URLs, and gives pacing, retries and body reads one operation deadline. An unknown small HTTP 200 response is not automatically retried as a block.
7. Explicit absolute quote origins remain stable even if another concurrent page request updates the client's preferred regional origin.
8. Validation occurs before geocoding or Airbnb requests. Zero/false/null, fractional guests, paired dates, price ordering and explicit bounding boxes are handled deliberately rather than by truthiness/coercion.
9. Geocoding uses a bounded cache; quote/search price responses remain uncached. Nominatim starts are serialized across geocoder instances in the process.
10. Optional HTTP uses exact routes, a required constant-time Bearer check, Host/Origin validation, bounded bodies/concurrency and graceful shutdown. Stdio remains the default.
11. Review lookup makes one page request after bounded dynamic metadata discovery; it exposes failures and never automatically fetches all history.
12. The package/manifest identify this fork. Offline checks run by default; live provider calls are explicit.

## Reviewed but not copied unchanged

| Source or change | Decision |
| --- | --- |
| Cirilus pinned review operation | Replaced with the dynamic discovery path above; regional origin follows the listing page. Review text retrieval is experimental until verified against a live provider response. |
| FabioFleitas fetch-all and fixed API metadata | Replaced by one page per call, bounded input and a shared deadline. API keys are neither logged nor returned. |
| elSam22 whole-search caching | Excluded to avoid stale prices, availability and request-context mismatches. Only geocoding is cached. |
| Blanket retries and permissive robots fallback | Replaced by bounded handling. 403/access challenges stop; unavailable robots rules are errors unless the user explicitly opts out. |
| Whole-branch merge of every fork | Conflicting old IDs, narrowed argument schemas and flattened price semantics would regress the base. Changes are adapted by capability and regression-tested. |

## Validation scope

`npm test` and `npm run test:offline` exercise deterministic fixtures and mocked full MCP calls. `npm run test:live` makes an explicit real dated-listing request. Fixtures prove parser and integration behavior for their captured shapes, not ongoing access to Airbnb from every host.

The combined output includes public review aggregates and cancellation summaries where available. The optional experimental reviews tool retrieves one page of public review text. It does not automatically retrieve an exhaustive history, private host data, a full calendar or a reservation action. Live reviews could not be verified from the build environment; the dynamic discovery path is source-backed and covered by deterministic fixtures.

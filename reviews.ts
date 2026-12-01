import * as cheerio from "cheerio";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { normalizeListingInput, publicContent } from "./listing.js";
import { resolveCurrency } from "./pricing.js";
import { isAirbnbUrl, isReviewAssetUrl } from "./network.js";

// Request/response fields: FabioFleitas/openbnb PR #31 (MIT), 1df7afda;
// bounded review pages and ratings: Cirilus/mcp-server-airbnb (MIT), 6ebbd443.
// Dynamic ReviewsSection discovery follows johnbalvin/pyairbnb (MIT), fc6f255f.
// Only public web-app metadata is read; no fixed API key or persisted hash is used.
export const REVIEW_SORTS = ["MOST_RECENT", "BEST_QUALITY", "RATING_ASC", "RATING_DESC"] as const;
type ReviewSort = typeof REVIEW_SORTS[number];
const DEFAULT_BUDGET_MS = 20000;
const MAX_OFFSET = 10000;
const CDN_ROOT = "https://a0.muscache.com/airbnb/static/packages/web/";

export const AIRBNB_LISTING_REVIEWS_TOOL: Tool = {
  name: "airbnb_listing_reviews",
  description: "Experimental: read one bounded page of public Airbnb guest reviews, including rating, publication date, comments and host response. Use nextOffset to continue with the same filters. Supports literal keyword search and Airbnb review-category tags; these do not expand synonyms. Dates in a listing URL do not filter reviews by stay dates. The website's review endpoint can change.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", pattern: "^[1-9][0-9]{0,19}$", description: "Numeric Airbnb listing ID, as a string." },
      url: { type: "string", maxLength: 2048, description: "Full Airbnb /rooms/ID URL. Tracking, booking dates and guest parameters are removed." },
      limit: { type: "integer", minimum: 1, maximum: 24, default: 10, description: "Maximum reviews for this page; no automatic all-history crawl." },
      offset: { type: "integer", minimum: 0, maximum: MAX_OFFSET, default: 0, description: "Offset returned as nextOffset by an earlier call using the same sort and filters." },
      sortingPreference: { type: "string", enum: [...REVIEW_SORTS], default: "MOST_RECENT", description: "Requested Airbnb sort; pageOrderVerified reports whether an observable date/rating ordering matches." },
      query: { type: "string", minLength: 1, maxLength: 200, description: "Literal review keyword or phrase, such as noise or air conditioning; not a synonym search." },
      tagName: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,63}$", description: "Category name from reviewTags, such as CLEANLINESS. An unknown category may return no reviews." },
      ignoreRobotsText: { type: "boolean", description: "Explicitly override robots.txt for this request." }
    },
    anyOf: [{ required: ["id"] }, { required: ["url"] }],
    additionalProperties: false
  }
};

export function normalizeReviewInput(params: unknown) {
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Review arguments must be an object");
  const values = params as Record<string, any>;
  const allowed = new Set(["id", "url", "limit", "offset", "sortingPreference", "query", "tagName", "ignoreRobotsText"]);
  for (const key of Object.keys(values)) if (!allowed.has(key)) throw new Error(`Unsupported review option: ${key}`);
  let inputUrl: URL | undefined;
  if (values.url !== undefined) {
    if (typeof values.url !== "string" || values.url.length > 2048) throw new Error("url must be a complete Airbnb listing URL of at most 2048 characters");
    try { inputUrl = new URL(values.url); } catch { throw new Error("url must be a complete Airbnb listing URL"); }
    // Review publication dates are independent of booking dates in a shared URL.
    inputUrl.search = "";
    inputUrl.hash = "";
  }
  const listing = normalizeListingInput({ id: values.id, url: inputUrl?.href });
  if (listing.id.length > 20) throw new Error("id must contain at most 20 digits");
  const listingUrl = inputUrl ?? listing.listingUrl;
  listingUrl.protocol = "https:";
  listingUrl.pathname = `/rooms/${listing.id}`;
  listingUrl.search = "";
  listingUrl.hash = "";
  const limit = values.limit ?? 10;
  const offset = values.offset ?? 0;
  if (values.limit === null || !Number.isSafeInteger(limit) || limit < 1 || limit > 24) throw new Error("limit must be a whole number from 1 to 24");
  if (values.offset === null || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET) throw new Error("offset must be a whole number from 0 to 10000");
  const sortingPreference = values.sortingPreference === undefined ? "MOST_RECENT" : values.sortingPreference;
  if (!(REVIEW_SORTS as readonly unknown[]).includes(sortingPreference)) throw new Error(`sortingPreference must be one of ${REVIEW_SORTS.join(", ")}`);
  if (values.query !== undefined && (typeof values.query !== "string" || !values.query.trim() || values.query.length > 200 || /[\u0000-\u001f\u007f]/.test(values.query))) {
    throw new Error("query must be a nonempty phrase of at most 200 characters without control characters");
  }
  if (values.tagName !== undefined && (typeof values.tagName !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(values.tagName))) throw new Error("tagName must be an uppercase review category name of at most 64 characters");
  if (values.ignoreRobotsText !== undefined && typeof values.ignoreRobotsText !== "boolean") throw new Error("ignoreRobotsText must be a boolean");
  return {
    id: listing.id as string, listingUrl, limit: limit as number, offset: offset as number,
    sortingPreference: sortingPreference as ReviewSort,
    query: values.query?.trim() as string | undefined, tagName: values.tagName as string | undefined,
    ignoreRobotsText: values.ignoreRobotsText === true
  };
}

export type ReviewContext = ReturnType<typeof normalizeReviewInput>;
type RequestOptions = { timeoutMs: number; ignoreRobotsTxt: boolean; headers?: Record<string, string> };
export type ReviewsClient = {
  fetchPage(url: string | URL, options: RequestOptions): Promise<{ html: string; url: string }>;
  fetchText(url: string | URL, options: RequestOptions): Promise<string>;
};

class ReviewError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

function pageMetadata(html: string) {
  const $ = cheerio.load(html);
  let injector: any = {};
  try { injector = JSON.parse($("#data-injector-instances").text()); } catch { /* may use the initializer instead */ }
  const configs: any[] = [];
  for (const entries of Object.values(injector ?? {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) if (entry?.[0] === "BootstrapDataToken") configs.push(entry?.[1]?.["layout-init"]?.api_config);
  }
  try { configs.push(JSON.parse($("#data-initializer-bootstrap").text())?.["layout-init"]?.api_config); } catch { /* optional */ }
  const apiKey = configs.map(config => config?.key).find(key => typeof key === "string" && /^[\w-]{8,100}$/.test(key));
  const manifestUrl = $("script[src], link[rel='preload'][href], link[rel='modulepreload'][href]").toArray()
    .map(element => $(element).attr("src") ?? $(element).attr("href")!)
    .find(url => isReviewAssetUrl(url) && /\/asyncRequire\.[a-f0-9]+\.js$/.test(new URL(url).pathname));
  if (!apiKey || !manifestUrl) throw new ReviewError("METADATA_UNAVAILABLE", "The public listing page lacks the metadata required to retrieve reviews");
  return { apiKey: apiKey as string, manifestUrl, currency: resolveCurrency(injector) ?? "USD" };
}

export function reviewAssetFromManifest(manifest: string): string {
  for (const match of manifest.matchAll(/["']([^"'\s<>\\]+)["']/g)) {
    const path = match[1];
    // Require an observed complete path, not a relative traversal or guessed chunk.
    if (!path.startsWith(CDN_ROOT) && !/^(?:common|[a-z]{2}(?:-[A-Za-z]{2,4})?)\/frontend\//.test(path)) continue;
    const url = new URL(path, CDN_ROOT);
    if (isReviewAssetUrl(url) && /\/ReviewsSection(?:\.prepare)?\.[a-f0-9]+\.js$/.test(url.pathname)) return url.href;
  }
  throw new ReviewError("METADATA_UNAVAILABLE", "Airbnb's public asset manifest does not identify the reviews module");
}

export function reviewOperationHash(script: string): string {
  const hashes = new Set([...script.matchAll(/(?:["']?name["']?)\s*:\s*["']StaysPdpReviewsQuery["']\s*,\s*(?:["']?type["']?)\s*:\s*["']query["']\s*,\s*(?:["']?operationId["']?)\s*:\s*["']([a-f0-9]{64})["']/g)].map(match => match[1]));
  if (hashes.size !== 1) throw new ReviewError("METADATA_UNAVAILABLE", "The public reviews module does not identify one supported reviews query");
  return [...hashes][0];
}

export function reviewRequest(context: ReviewContext, origin: string, currency: string, hash: string): URL {
  if (!isAirbnbUrl(origin) || new URL(origin).origin !== origin || !/^[A-Z]{3}$/.test(currency) || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new ReviewError("INVALID_METADATA", "Reviews request metadata is invalid");
  }
  const url = new URL(`/api/v3/StaysPdpReviewsQuery/${hash}`, origin);
  const pdpReviewsRequest = {
    fieldSelector: "for_p3_translation_only", forPreview: false,
    limit: context.limit, first: context.limit, offset: String(context.offset),
    showingTranslationButton: false, sortingPreference: context.sortingPreference,
    checkinDate: null, checkoutDate: null,
    numberOfAdults: "1", numberOfChildren: "0", numberOfInfants: "0", numberOfPets: "0",
    amenityFilters: null,
    ...(context.query ? { query: context.query } : {}),
    ...(context.tagName ? { tagName: context.tagName } : {})
  };
  url.searchParams.set("operationName", "StaysPdpReviewsQuery");
  url.searchParams.set("locale", "en");
  url.searchParams.set("currency", currency);
  url.searchParams.set("variables", JSON.stringify({ id: Buffer.from(`StayListing:${context.id}`).toString("base64"), pdpReviewsRequest }));
  url.searchParams.set("extensions", JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }));
  return url;
}

function plainText(value: unknown, maxLength: number): { value: string | null; truncated: boolean } {
  if (typeof value !== "string") return { value: null, truncated: false };
  const text = publicContent(value) as string;
  return { value: text ? text.slice(0, maxLength) : null, truncated: text.length > maxLength };
}

function reviewDate(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40 || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return null;
  const day = value.slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === day && Number.isFinite(Date.parse(value)) ? value : null;
}

export function parseReviews(payload: any, context: Pick<ReviewContext, "limit" | "offset" | "sortingPreference" | "query" | "tagName">) {
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    const stale = payload.errors.some((error: any) => /PersistedQueryNotFound/i.test(typeof error?.message === "string" ? error.message : ""));
    throw new ReviewError(stale ? "OPERATION_UNAVAILABLE" : "RESPONSE_ERROR", stale
      ? "Airbnb did not recognize the reviews operation discovered in its public assets"
      : "Airbnb returned an error for the requested reviews");
  }
  const block = payload?.data?.presentation?.stayProductDetailPage?.reviews;
  if (!Array.isArray(block?.reviews) || block.reviews.length > context.limit) throw new ReviewError("UNEXPECTED_RESPONSE", "Airbnb's reviews response does not match the requested bounded page");
  const raw = block.reviews;
  let skippedMalformedReviews = 0;
  let duplicateReviews = 0;
  const seen = new Set<string>();
  const reviews = raw.flatMap((row: any) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) { skippedMalformedReviews++; return []; }
    const id = typeof row.id === "string" && row.id.length <= 128 ? row.id
      : Number.isSafeInteger(row.id) && row.id >= 0 ? String(row.id) : null;
    const comments = plainText(row.comments, 3000);
    const hostResponse = plainText(row.responder?.response ?? row.response, 2000);
    const rating = typeof row.rating === "number" && Number.isFinite(row.rating) && row.rating >= 1 && row.rating <= 5 ? row.rating : null;
    if (!id && comments.value === null && rating === null) { skippedMalformedReviews++; return []; }
    if (id && seen.has(id)) { duplicateReviews++; return []; }
    if (id) seen.add(id);
    return [{
      id, rating, comments: comments.value, createdAt: reviewDate(row.createdAt),
      language: typeof row.language === "string" && /^[a-z]{2,3}(?:[-_][A-Za-z]{2,4})?$/.test(row.language) ? row.language : null,
      reviewer: plainText(row.reviewer?.firstName, 100).value,
      hostResponse: hostResponse.value,
      ...(comments.truncated ? { commentsTruncated: true } : {}),
      ...(hostResponse.truncated ? { hostResponseTruncated: true } : {})
    }];
  });
  const count = block.metadata?.reviewsCount;
  const inconsistentTotal = Number.isSafeInteger(count) && count >= 0 && raw.length > 0 && count < context.offset + raw.length;
  const total: number | null = Number.isSafeInteger(count) && count >= 0 && !inconsistentTotal ? count : null;
  const reviewTags = (Array.isArray(block.metadata?.reviewTags) ? block.metadata.reviewTags : []).slice(0, 50).flatMap((tag: any) => {
    if (typeof tag?.name !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(tag.name)) return [];
    return [{ name: tag.name, localizedName: plainText(tag.localizedName, 100).value,
      count: Number.isSafeInteger(tag.count) && tag.count >= 0 ? tag.count : null }];
  });
  const consumed = context.offset + raw.length;
  const more = raw.length > 0 && (total === null ? raw.length === context.limit : consumed < total);
  const nextOffset = more && consumed <= MAX_OFFSET ? consumed : null;
  let pageOrderVerified: boolean | null = null;
  const ordered = (values: number[], descending: boolean) => values.every((value, index) => index === 0 || (descending ? values[index - 1] >= value : values[index - 1] <= value));
  if (reviews.length) {
    if (context.sortingPreference === "MOST_RECENT" && reviews.every((row: any) => row.createdAt !== null)) pageOrderVerified = ordered(reviews.map((row: any) => Date.parse(row.createdAt)), true);
    if (context.sortingPreference.startsWith("RATING_") && reviews.every((row: any) => row.rating !== null)) pageOrderVerified = ordered(reviews.map((row: any) => row.rating), context.sortingPreference === "RATING_DESC");
  }
  return {
    total, returned: reviews.length, rawReturned: raw.length, nextOffset, reviewTags, reviews, pageOrderVerified,
    parseDiagnostics: { skippedMalformedReviews, duplicateReviews, inconsistentTotal },
    coverage: {
      scope: "single_page", fullReviewHistoryIncluded: !context.query && !context.tagName && context.offset === 0 && total !== null && total === reviews.length && skippedMalformedReviews === 0 && duplicateReviews === 0 && !reviews.some((row: any) => row.commentsTruncated || row.hostResponseTruncated),
      stopReason: more ? nextOffset === null ? "offset_limit" : "page_limit" : raw.length === 0 ? "empty_page" : total === null ? "short_page" : "total_reached",
      note: "Only one public review page is requested. Continue with nextOffset and the same sort and filters. Offsets can change as reviews are added or removed. createdAt is the review publication date, not the dates of a booked stay. Missing fields remain unknown; any truncated text is flagged."
    }
  };
}

// Cache only immutable asset identities and their operation hash, never review data
// or the per-page public bootstrap key. A new manifest URL forces fresh discovery.
const operationCache = new Map<string, { assetUrl: string; hash: string }>();

export async function fetchReviews(context: ReviewContext, client: ReviewsClient, options: { timeoutMs?: number } = {}) {
  let listingUrl = context.listingUrl.href;
  const base = () => ({
    source: "airbnb_public_reviews", experimental: true, listingId: context.id, listingUrl,
    retrievedAt: new Date().toISOString(), offset: context.offset, limit: context.limit,
    sortingPreference: context.sortingPreference, query: context.query ?? null, tagName: context.tagName ?? null
  });
  let manifestUrl: string | undefined;
  try {
    const timeoutMs = options.timeoutMs ?? DEFAULT_BUDGET_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 25000) throw new ReviewError("INVALID_BUDGET", "Review lookup timeout must be between 1 and 25000ms");
    if (!isAirbnbUrl(context.listingUrl)) throw new ReviewError("INVALID_ORIGIN", "Review pages must use a recognized HTTPS Airbnb website");
    const deadline = Date.now() + timeoutMs;
    async function withinBudget<T>(work: (remainingMs: number) => Promise<T>): Promise<T> {
      const remaining = deadline - Date.now();
      const timeout = () => new ReviewError("TIMEOUT", "The overall review lookup time budget was exhausted");
      if (remaining <= 0) throw timeout();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([work(remaining), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout()), remaining); })]);
      } finally { clearTimeout(timer); }
    }
    const settings = (timeoutMs: number, headers?: Record<string, string>) => ({ timeoutMs, ignoreRobotsTxt: context.ignoreRobotsText, ...(headers ? { headers } : {}) });
    const page = await withinBudget(remaining => client.fetchPage(context.listingUrl, settings(remaining)));
    const served = new URL(page.url);
    if (!isAirbnbUrl(served) || served.pathname.match(/^\/rooms\/(?:plus\/)?([1-9]\d*)\/?$/)?.[1] !== context.id) throw new ReviewError("INVALID_ORIGIN", "Airbnb returned a different listing page or an unsupported origin");
    listingUrl = new URL(`/rooms/${context.id}`, served.origin).href;
    const metadata = pageMetadata(page.html);
    manifestUrl = metadata.manifestUrl;
    let operation = operationCache.get(manifestUrl);
    if (!operation) {
      const manifest = await withinBudget(remaining => client.fetchText(metadata.manifestUrl, settings(remaining)));
      const assetUrl = reviewAssetFromManifest(manifest);
      const script = await withinBudget(remaining => client.fetchText(assetUrl, settings(remaining)));
      operation = { assetUrl, hash: reviewOperationHash(script) };
      if (operationCache.size >= 4) operationCache.clear();
      operationCache.set(manifestUrl, operation);
    }
    const url = reviewRequest(context, served.origin, metadata.currency, operation.hash);
    const raw = await withinBudget(remaining => client.fetchText(url, settings(remaining, {
      Accept: "application/json", "X-Airbnb-API-Key": metadata.apiKey,
      "X-Airbnb-GraphQL-Platform": "web", "X-Airbnb-GraphQL-Platform-Client": "minimalist-niobe",
      Referer: listingUrl
    })));
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { throw new ReviewError("UNEXPECTED_RESPONSE", "Airbnb did not return valid review JSON"); }
    return { ...base(), status: "ok" as const, ...parseReviews(payload, context) };
  } catch (error) {
    if (manifestUrl && error instanceof ReviewError && error.code === "OPERATION_UNAVAILABLE") operationCache.delete(manifestUrl);
    const failure = safeFailure(error);
    return { ...base(), status: failure.blocked ? "blocked" as const : "error" as const,
      error: failure.error, total: null, returned: 0, nextOffset: null, reviews: [], reviewTags: [],
      coverage: { scope: "single_page", fullReviewHistoryIncluded: false, note: "Reviews could not be retrieved. This failure does not imply that the listing has no reviews." } };
  }
}

function safeFailure(error: unknown) {
  // Do not forward exception messages: HTTP clients may include request URLs or
  // headers. Only our own static messages and recognized network codes are public.
  if (error instanceof ReviewError) return { blocked: false, error: { code: error.code, message: error.message } };
  const value = error as { code?: unknown; status?: unknown; retryAfterMs?: unknown } | null;
  const messages: Record<string, string> = {
    ROBOTS_BLOCKED: "Airbnb robots.txt disallows the requested review page or endpoint",
    ROBOTS_UNAVAILABLE: "Airbnb robots.txt could not be verified",
    ACCESS_CHALLENGE: "Airbnb returned an access challenge; review requests stopped",
    TIMEOUT: "The overall review lookup time budget was exhausted",
    HTTP_ERROR: "Airbnb returned an unsuccessful HTTP response for reviews",
    RATE_LIMITED: "Airbnb requested a longer wait before another review request",
    RETRY_AFTER_TOO_LONG: "Airbnb requested a longer wait before another review request",
    INVALID_ORIGIN: "Review discovery encountered an unsupported origin or asset",
    INVALID_REDIRECT: "Airbnb redirected the review request outside the supported origins",
    UNEXPECTED_PAGE: "Airbnb returned an unsupported listing page for review discovery",
    REDIRECT_LOOP: "Review discovery could not resolve Airbnb's regional redirect"
  };
  const code = typeof value?.code === "string" && Object.prototype.hasOwnProperty.call(messages, value.code) ? value.code : "REQUEST_FAILED";
  const status = typeof value?.status === "number" && Number.isInteger(value.status) && value.status >= 100 && value.status <= 599 ? value.status : undefined;
  const retryAfterMs = typeof value?.retryAfterMs === "number" && Number.isFinite(value.retryAfterMs) && value.retryAfterMs >= 0 ? value.retryAfterMs : undefined;
  return { blocked: code === "ROBOTS_BLOCKED" || code === "ACCESS_CHALLENGE" || status === 403,
    error: { code, message: messages[code] ?? "Airbnb reviews could not be retrieved", ...(status ? { httpStatus: status } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } };
}

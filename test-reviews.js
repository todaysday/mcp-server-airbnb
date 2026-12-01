import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Response } from 'node-fetch';
import { createAirbnbClient } from './dist/network.js';
import {
  AIRBNB_LISTING_REVIEWS_TOOL, normalizeReviewInput, reviewAssetFromManifest,
  reviewOperationHash, reviewRequest, parseReviews, fetchReviews
} from './dist/reviews.js';

const fixture = name => readFileSync(new URL(`./test/fixtures/reviews-${name}`, import.meta.url), 'utf8');
const html = fixture('page.html');
const manifest = fixture('manifest.js');
const operation = fixture('operation.js');
const payload = JSON.parse(fixture('response.json'));
const clonePayload = () => structuredClone(payload);
const block = json => json.data.presentation.stayProductDetailPage.reviews;
const context = extra => normalizeReviewInput({ id: '1765966961853129231', limit: 2, ...extra });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let version = 100000;

function mockClient({ body = payload, pageHtml = html, pageUrl = 'https://www.airbnb.co.uk/rooms/1765966961853129231', fail } = {}) {
  const calls = [];
  const distinctHtml = pageHtml.replace('abcdef1234', (++version).toString(16).padStart(10, '0'));
  return {
    calls,
    client: {
      async fetchPage(url, settings) { calls.push({ kind: 'page', url: String(url), settings }); return { html: distinctHtml, url: pageUrl }; },
      async fetchText(url, settings) {
        calls.push({ kind: 'text', url: String(url), settings });
        if (fail) throw fail;
        if (String(url).includes('/asyncRequire.')) return manifest;
        if (String(url).includes('/ReviewsSection.')) return operation;
        return JSON.stringify(body);
      }
    }
  };
}

test('reviews normalize listing IDs and regional URLs while removing booking dates, guests and tracking', () => {
  const out = normalizeReviewInput({ url: 'http://www.airbnb.fr/rooms/plus/1765966961853129231?check_in=not-a-date&adults=garbage&tracking=x#reviews', query: ' quiet room ' });
  assert.equal(out.id, '1765966961853129231');
  assert.equal(out.listingUrl.href, 'https://www.airbnb.fr/rooms/1765966961853129231');
  assert.equal(out.query, 'quiet room');
  assert.equal(out.limit, 10);
  assert.equal(out.offset, 0);
  assert.equal(out.sortingPreference, 'MOST_RECENT');
  assert.equal(out.ignoreRobotsText, false);
  assert.equal(AIRBNB_LISTING_REVIEWS_TOOL.inputSchema.properties.limit.maximum, 24);
  assert.equal(AIRBNB_LISTING_REVIEWS_TOOL.inputSchema.additionalProperties, false);
});

test('reviews reject unsupported domains, conflicting IDs and malformed bounds or filters before requests', () => {
  const invalid = [null, [], {}, { id: 123 }, { id: '0' }, { id: '123456789012345678901' },
    { url: 'https://airbnb.com.attacker.test/rooms/123' }, { url: 'https://user@www.airbnb.com/rooms/123' },
    { url: 'https://www.airbnb.com:8443/rooms/123' }, { url: 'https://www.airbnb.com/rooms/123/other' },
    { id: '123', url: 'https://www.airbnb.com/rooms/456' },
    ...[-1, 0, 25, 1.5, '2', null, true].map(limit => ({ id: '123', limit })),
    ...[-1, 10001, 1.5, '0', null].map(offset => ({ id: '123', offset })),
    { id: '123', sortingPreference: null }, { id: '123', sortingPreference: 'SCORE_ASC' },
    { id: '123', query: '' }, { id: '123', query: '  ' }, { id: '123', query: 'a\nb' }, { id: '123', query: 'a'.repeat(201) },
    { id: '123', tagName: 'cleanliness' }, { id: '123', tagName: [] }, { id: '123', tagName: 'A'.repeat(65) },
    { id: '123', ignoreRobotsText: 'true' }, { id: '123', checkin: '2027-01-01' }
  ];
  for (const value of invalid) assert.throws(() => normalizeReviewInput(value), JSON.stringify(value));
});

test('review discovery accepts only observed versioned ReviewsSection assets and one exact query', () => {
  const asset = reviewAssetFromManifest(manifest);
  assert.equal(asset, 'https://a0.muscache.com/airbnb/static/packages/web/common/frontend/gp-stays-pdp-sections/migrated-sections/ReviewsSection/ReviewsSection.prepare.aabbccdd11.js');
  assert.equal(reviewOperationHash(operation), 'a'.repeat(64));
  assert.equal(reviewOperationHash(operation.replaceAll("'", '"').replace('name:', '"name":')), 'a'.repeat(64));
  for (const altered of [operation.replace('StaysPdpReviewsQuery', 'StaysPdpBookItQuery'), operation.replace("type:'query'", "type:'mutation'"), operation.replace('a'.repeat(64), 'abc'), operation + operation.replace('a'.repeat(64), 'b'.repeat(64))]) assert.throws(() => reviewOperationHash(altered));
  for (const text of ['"https://evil.test/ReviewsSection.abcdef1234.js"', manifest.replace('common/frontend', '../../common/frontend'), manifest.replace('ReviewsSection.prepare.', 'Unrelated.'), `"${asset}?api-key=do-not-forward"`]) assert.throws(() => reviewAssetFromManifest(text));
});

test('review requests bind the correct legacy listing entity, regional origin, page and filters without booking dates', () => {
  const c = context({ offset: 24, sortingPreference: 'RATING_ASC', query: 'quiet room', tagName: 'CLEANLINESS' });
  const url = reviewRequest(c, 'https://www.airbnb.fr', 'EUR', 'b'.repeat(64));
  assert.equal(url.origin, 'https://www.airbnb.fr');
  assert.match(url.pathname, /\/api\/v3\/StaysPdpReviewsQuery\/b{64}$/);
  const variables = JSON.parse(url.searchParams.get('variables'));
  assert.equal(Buffer.from(variables.id, 'base64').toString('utf8'), `StayListing:${c.id}`);
  assert.equal(variables.pdpReviewsRequest.offset, '24');
  assert.equal(variables.pdpReviewsRequest.first, 2);
  assert.equal(variables.pdpReviewsRequest.limit, 2);
  assert.equal(variables.pdpReviewsRequest.query, 'quiet room');
  assert.equal(variables.pdpReviewsRequest.tagName, 'CLEANLINESS');
  assert.equal(variables.pdpReviewsRequest.checkinDate, null);
  assert.equal(variables.pdpReviewsRequest.checkoutDate, null);
  assert.equal(url.searchParams.has('apiKey'), false);
  assert.throws(() => reviewRequest(c, 'https://evil.test', 'EUR', 'b'.repeat(64)));
  assert.throws(() => reviewRequest(c, 'https://www.airbnb.com/path', 'EUR', 'b'.repeat(64)));
});

test('review parser retains text, ratings, publication dates, names, host responses and bounded tags', () => {
  const out = parseReviews(payload, context());
  assert.equal(out.total, 3);
  assert.equal(out.returned, 2);
  assert.equal(out.nextOffset, 2);
  assert.equal(out.reviews[0].comments, 'A quiet room.\nEasy check-in.');
  assert.equal(out.reviews[0].rating, 4);
  assert.equal(out.reviews[0].createdAt, '2026-11-20T12:00:00Z');
  assert.equal(out.reviews[0].reviewer, 'Alex');
  assert.equal(out.reviews[0].hostResponse, 'Thank you!');
  assert.equal(out.reviews[1].hostResponse, 'Welcome back anytime.');
  assert.equal(out.pageOrderVerified, true);
  assert.equal(out.coverage.fullReviewHistoryIncluded, false);
  assert.deepEqual(out.reviewTags[0], { name: 'CLEANLINESS', localizedName: 'Cleanliness', count: 2 });
  assert.doesNotMatch(JSON.stringify(out), /pictureUrl|loggingContext|<mark>/);
});

test('unknown ratings and invalid publication dates stay unknown; observable sort disagreements are explicit', () => {
  const changed = clonePayload();
  block(changed).reviews[0].rating = '4';
  block(changed).reviews[0].createdAt = '2026-02-30T12:00:00Z';
  const unknown = parseReviews(changed, context({ sortingPreference: 'RATING_ASC' }));
  assert.equal(unknown.reviews[0].rating, null);
  assert.equal(unknown.reviews[0].createdAt, null);
  assert.equal(unknown.pageOrderVerified, null);
  assert.equal(parseReviews(payload, context({ sortingPreference: 'RATING_ASC' })).pageOrderVerified, true);
  assert.equal(parseReviews(payload, context({ sortingPreference: 'RATING_DESC' })).pageOrderVerified, false);
  assert.equal(parseReviews(payload, context({ sortingPreference: 'BEST_QUALITY' })).pageOrderVerified, null);
  block(changed).reviews.reverse();
  block(changed).reviews[1].createdAt = '2026-11-20T12:00:00Z';
  assert.equal(parseReviews(changed, context()).pageOrderVerified, false);
});

test('pagination advances by consumed rows, not projected count, and handles unknown totals and the offset bound', () => {
  const changed = clonePayload();
  block(changed).reviews = [block(changed).reviews[0], null, block(changed).reviews[0]];
  delete block(changed).metadata.reviewsCount;
  const out = parseReviews(changed, context({ limit: 3 }));
  assert.equal(out.total, null);
  assert.equal(out.returned, 1);
  assert.equal(out.nextOffset, 3);
  assert.deepEqual(out.parseDiagnostics, { skippedMalformedReviews: 1, duplicateReviews: 1, inconsistentTotal: false });
  const bounded = parseReviews(changed, context({ limit: 3, offset: 10000 }));
  assert.equal(bounded.nextOffset, null);
  assert.equal(bounded.coverage.stopReason, 'offset_limit');
  block(changed).reviews = [];
  const empty = parseReviews(changed, context());
  assert.equal(empty.nextOffset, null);
  assert.equal(empty.total, null);
  assert.equal(empty.coverage.fullReviewHistoryIncluded, false);
});

test('an empty success differs from a missing payload, and completeness never includes a filtered subset', () => {
  const changed = clonePayload();
  block(changed).reviews = [];
  block(changed).metadata.reviewsCount = 0;
  assert.equal(parseReviews(changed, context()).coverage.fullReviewHistoryIncluded, true);
  assert.equal(parseReviews(changed, context({ tagName: 'CLEANLINESS' })).coverage.fullReviewHistoryIncluded, false);
  assert.throws(() => parseReviews({}, context()));
  assert.throws(() => parseReviews({ errors: [{ message: 'Private upstream detail' }] }, context()), /Airbnb returned an error/);
  assert.throws(() => parseReviews(payload, context({ limit: 1 })), /bounded page/);
  block(changed).reviews = block(clonePayload()).reviews;
  assert.equal(parseReviews(changed, context()).total, null);
  assert.equal(parseReviews(changed, context()).parseDiagnostics.inconsistentTotal, true);
});

test('long review and host text has explicit truncation flags', () => {
  const changed = clonePayload();
  block(changed).reviews[0].comments = 'x'.repeat(3100);
  block(changed).reviews[0].responder.response = 'y'.repeat(2100);
  const first = parseReviews(changed, context()).reviews[0];
  assert.equal(first.comments.length, 3000);
  assert.equal(first.commentsTruncated, true);
  assert.equal(first.hostResponse.length, 2000);
  assert.equal(first.hostResponseTruncated, true);
});

test('reviews fetch one page through dynamic metadata and keep API keys only in same-origin request headers', async () => {
  const { client, calls } = mockClient();
  const out = await fetchReviews(context({ ignoreRobotsText: true }), client);
  assert.equal(out.status, 'ok');
  assert.equal(Object.hasOwn(out, 'experimental'), false);
  assert.equal(out.listingUrl, 'https://www.airbnb.co.uk/rooms/1765966961853129231');
  assert.equal(out.nextOffset, 2);
  assert.equal(calls.length, 4);
  assert.equal(calls.filter(call => call.url.includes('/api/v3/')).length, 1);
  assert.equal(new URL(calls[3].url).origin, 'https://www.airbnb.co.uk');
  assert.equal(calls[3].settings.headers['X-Airbnb-API-Key'], 'fixture-public-web-key');
  assert.ok(calls.every(call => call.settings.ignoreRobotsTxt === true));
  assert.ok(calls.slice(0, 3).every(call => !call.settings.headers));
  assert.doesNotMatch(JSON.stringify(out), /fixture-public-web-key|operationId|api_config/);
});

test('the initializer bootstrap is accepted, but missing metadata never triggers a pinned-hash request', async () => {
  const initializer = html.replace(/<script id="data-injector-instances">[\s\S]*?<\/script>/,
    '<script id="data-initializer-bootstrap">{"layout-init":{"canonical_host":"www.airbnb.co.uk","api_config":{"key":"initializer-public-key","baseUrl":"/api"}}}</script>');
  const good = mockClient({ pageHtml: initializer });
  assert.equal((await fetchReviews(context(), good.client)).status, 'ok');
  assert.equal(good.calls.at(-1).settings.headers['X-Airbnb-API-Key'], 'initializer-public-key');
  const missing = mockClient({ pageHtml: '<script id="data-deferred-state-0">{}</script>' });
  const failure = await fetchReviews(context(), missing.client);
  assert.equal(failure.status, 'error');
  assert.equal(failure.error.code, 'METADATA_UNAVAILABLE');
  assert.equal(missing.calls.length, 1);
  assert.equal(failure.total, null);
});

test('immutable asset hashes may be reused, but every review call fetches a new page and review payload', async () => {
  const { client, calls } = mockClient();
  assert.equal((await fetchReviews(context(), client)).status, 'ok');
  assert.equal((await fetchReviews(context({ offset: 2 }), client)).status, 'ok');
  assert.equal(calls.filter(call => call.kind === 'page').length, 2);
  assert.equal(calls.filter(call => call.url.includes('/asyncRequire.')).length, 1);
  assert.equal(calls.filter(call => call.url.includes('/ReviewsSection.')).length, 1);
  assert.equal(calls.filter(call => call.url.includes('/api/v3/')).length, 2);
});

test('an unavailable operation fails once without a fixed-hash fallback and expires only its metadata cache', async () => {
  const body = { errors: [{ message: 'PersistedQueryNotFound fixture-public-web-key' }] };
  const { client, calls } = mockClient({ body });
  const failed = await fetchReviews(context(), client);
  assert.equal(failed.status, 'error');
  assert.equal(failed.error.code, 'OPERATION_UNAVAILABLE');
  assert.equal(calls.filter(call => call.url.includes('/api/v3/')).length, 1);
  assert.doesNotMatch(JSON.stringify(failed), /fixture-public-web-key/);
  delete body.errors;
  body.data = payload.data;
  const retried = await fetchReviews(context(), client);
  assert.equal(retried.status, 'ok');
  assert.equal(calls.filter(call => call.url.includes('/asyncRequire.')).length, 2);
  assert.equal(calls.filter(call => call.url.includes('/ReviewsSection.')).length, 2);
  assert.equal(calls.filter(call => call.url.includes('/api/v3/')).length, 2);
});

test('one shared budget includes page, manifest and chunk reads and prevents a late review request', async () => {
  const times = [];
  const { client } = mockClient();
  const page = client.fetchPage;
  client.fetchPage = async (...args) => { times.push(args[1].timeoutMs); await delay(5); return page(...args); };
  const text = client.fetchText;
  client.fetchText = async (...args) => {
    times.push(args[1].timeoutMs);
    if (String(args[0]).includes('/ReviewsSection.')) return new Promise(() => {});
    await delay(5);
    return text(...args);
  };
  const started = Date.now();
  const out = await fetchReviews(context(), client, { timeoutMs: 40 });
  assert.equal(out.status, 'error');
  assert.equal(out.error.code, 'TIMEOUT');
  assert.ok(Date.now() - started < 500);
  assert.equal(times.length, 3);
  assert.ok(times[1] < times[0] && times[2] < times[1]);
});

test('blocked and failed requests expose safe diagnostics without echoing headers, keys or arbitrary upstream errors', async () => {
  const blocked = mockClient({ fail: Object.assign(new Error('secret fixture-public-web-key https://evil.test/?key=secret'), { code: 'ROBOTS_BLOCKED' }) });
  const result = await fetchReviews(context(), blocked.client);
  assert.equal(result.status, 'blocked');
  assert.equal(result.error.code, 'ROBOTS_BLOCKED');
  assert.equal(result.total, null);
  assert.doesNotMatch(JSON.stringify(result), /fixture-public-web-key|evil\.test|secret/);
  const failed = mockClient({ fail: new Error('X-Airbnb-API-Key: never-return-this') });
  const failure = await fetchReviews(context(), failed.client);
  assert.equal(failure.status, 'error');
  assert.equal(failure.error.code, 'REQUEST_FAILED');
  assert.doesNotMatch(JSON.stringify(failure), /never-return-this/);
  const foreign = mockClient({ pageUrl: 'https://evil.test/rooms/1765966961853129231' });
  assert.equal((await fetchReviews(context(), foreign.client)).error.code, 'INVALID_ORIGIN');
  assert.equal(foreign.calls.length, 1);
});

test('the shared client checks robots on the resolved regional reviews endpoint', async () => {
  const calls = [];
  const pageHtml = html.replace('abcdef1234', (++version).toString(16).padStart(10, '0'));
  const client = createAirbnbClient({ baseUrl: 'https://www.airbnb.fr', minIntervalMs: 0, maxRetries: 0,
    fetcher: async url => {
      calls.push(String(url));
      const parsed = new URL(url);
      if (parsed.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /rooms/\nDisallow: /api/');
      if (parsed.pathname.startsWith('/rooms/')) return new Response(pageHtml);
      if (parsed.pathname.includes('/asyncRequire.')) return new Response(manifest);
      if (parsed.pathname.includes('/ReviewsSection.')) return new Response(operation);
      throw new Error('The disallowed review API must not be fetched');
    }
  });
  const out = await fetchReviews(context(), client);
  assert.equal(out.status, 'blocked');
  assert.equal(out.error.code, 'ROBOTS_BLOCKED');
  assert.ok(calls.includes('https://www.airbnb.fr/robots.txt'));
  assert.equal(calls.some(url => url.includes('/api/v3/')), false);
});

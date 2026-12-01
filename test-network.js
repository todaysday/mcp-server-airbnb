import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Response } from 'node-fetch';
import { createAirbnbClient, detectAirbnbHandoff, isAirbnbUrl, isQuoteAssetUrl, isReviewAssetUrl, normalizeAirbnbBaseUrl, retryDelayMs } from './dist/network.js';

const content = '<script id="data-deferred-state-0">{"niobeClientData":[]}</script>';
const response = (text = content, status = 200, headers = {}) => new Response(text, { status, headers });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const client = (fetcher, extra = {}) => createAirbnbClient({ fetcher, minIntervalMs: 0, ignoreRobotsTxt: true, ...extra });
const asset = 'https://a0.muscache.com/airbnb/static/packages/web/en/frontend/PdpPlatformRoute.test123.js';
const reviewManifest = 'https://a0.muscache.com/airbnb/static/packages/web/en/frontend/airmetro/browser/asyncRequire.abc123.js';
const reviewChunk = 'https://a0.muscache.com/airbnb/static/packages/web/common/frontend/gp-stays-pdp-sections/migrated-sections/ReviewsSection/ReviewsSection.prepare.deadbeef.js';

test('regional origin and asset validation reject lookalikes, credentials, non-HTTPS and arbitrary CDN paths', () => {
  for (const url of ['https://www.airbnb.co.uk', 'https://airbnb.fr/rooms/12', 'https://www.airbnb.com.sg']) assert.equal(isAirbnbUrl(url), true);
  for (const url of ['http://airbnb.com', 'https://airbnb.example', 'https://airbnb.com.attacker.test', 'https://evil.airbnb.com', 'https://user@airbnb.com', 'https://airbnb.com:8443', 'https://127.0.0.1']) assert.equal(isAirbnbUrl(url), false);
  assert.equal(normalizeAirbnbBaseUrl(' https://www.airbnb.co.uk/s/Paris/ '), 'https://www.airbnb.co.uk');
  assert.throws(() => normalizeAirbnbBaseUrl('https://localhost'), /recognized Airbnb/);
  assert.equal(isQuoteAssetUrl(asset), true);
  for (const url of [asset.replace('muscache.com', 'muscache.com.attacker.test'), asset.replace('PdpPlatformRoute.', 'Unrelated.'), `${asset}?secret=x`, 'https://a0.muscache.com/arbitrary.js']) assert.equal(isQuoteAssetUrl(url), false);
  assert.equal(detectAirbnbHandoff("<form action='https://www.airbnb.com.sg/v2/domain_switch/handoff'></form>"), 'https://www.airbnb.com.sg');
  assert.equal(detectAirbnbHandoff('<form action="https://airbnb.com.attacker.test/v2/domain_switch/handoff"></form>'), null);
  assert.equal(detectAirbnbHandoff(content + '<form action="https://www.airbnb.fr/v2/domain_switch/handoff"></form>'), null);
});

test('review metadata allows only exact versioned manifest and review chunk paths', async () => {
  for (const url of [reviewManifest, reviewChunk, reviewChunk.replace('.prepare.deadbeef', '.f259aaead8'), reviewManifest.replace('/en/', '/pt-BR/')]) assert.equal(isReviewAssetUrl(url), true);
  for (const url of [asset, reviewManifest.replace('https:', 'http:'), reviewManifest.replace('a0.muscache.com', 'a0.muscache.com.attacker.test'), `${reviewManifest}?x=1`, `${reviewChunk}#fragment`, reviewChunk.replace('ReviewsSection.prepare.', 'ReviewsSection.other.'), reviewManifest.replace('/en/', '/foo/../en/'), reviewManifest.replace('/en/', '/foo/%2e%2e/en/'), reviewManifest.replace('abc123', 'current')]) assert.equal(isReviewAssetUrl(url), false, url);
  const calls = [];
  const airbnb = client(async url => { calls.push(url); return response('operation metadata'); });
  assert.equal(await airbnb.fetchText(reviewManifest), 'operation metadata');
  assert.equal(await airbnb.fetchText(reviewChunk), 'operation metadata');
  await assert.rejects(airbnb.fetchText(reviewManifest.replace('asyncRequire.', 'arbitrary.')), error => error.code === 'INVALID_ORIGIN');
  await assert.rejects(airbnb.fetchPage(reviewChunk), error => error.code === 'INVALID_ORIGIN');
  assert.deepEqual(calls, [reviewManifest, reviewChunk]);
});

test('startup is offline and a regional handoff preserves dates, guests and currency', async () => {
  const calls = [];
  const airbnb = client(async url => {
    calls.push(url);
    return new URL(url).origin === 'https://www.airbnb.com'
      ? response('<form action="https://www.airbnb.co.uk/v2/domain_switch/handoff"></form>')
      : response();
  });
  assert.equal(calls.length, 0);
  const url = 'https://www.airbnb.com/rooms/123?check_in=2027-01-01&check_out=2027-01-05&adults=2&currency=USD';
  const first = await airbnb.fetchPage(url);
  assert.equal(first.url, url.replace('www.airbnb.com', 'www.airbnb.co.uk'));
  assert.equal(airbnb.baseUrl, 'https://www.airbnb.co.uk');
  await airbnb.fetchPage(url);
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[2]).origin, 'https://www.airbnb.co.uk');
});

test('an interleaved regional page cannot reroute another listing quote or its robots check', async () => {
  const calls = [];
  let releaseQuote;
  const pause = new Promise(resolve => { releaseQuote = resolve; });
  const airbnb = client(async url => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === '/robots.txt') return response(parsed.hostname.endsWith('.co.uk')
      ? 'User-agent: *\nDisallow: /api/' : 'User-agent: *\nDisallow: /private/');
    if (parsed.pathname === '/rooms/2' && parsed.hostname.endsWith('.com')) return response('<form action="https://www.airbnb.co.uk/v2/domain_switch/handoff"></form>');
    if (parsed.pathname.startsWith('/api/')) return response('{"origin":"com"}');
    return response();
  }, { ignoreRobotsTxt: false });
  const first = await airbnb.fetchPage('https://www.airbnb.com/rooms/1');
  const pendingQuote = (async () => {
    await pause;
    const url = new URL('/api/v3/StaysPdpBookItQuery/hash', first.url);
    assert.equal(await airbnb.isAllowed(url), true);
    return airbnb.fetchText(url);
  })();
  await airbnb.fetchPage('https://www.airbnb.com/rooms/2');
  assert.equal(airbnb.baseUrl, 'https://www.airbnb.co.uk');
  releaseQuote();
  assert.equal(await pendingQuote, '{"origin":"com"}');
  assert.equal(calls.at(-1), 'https://www.airbnb.com/api/v3/StaysPdpBookItQuery/hash');
  assert.equal(await airbnb.isAllowed('https://www.airbnb.co.uk/api/v3/StaysPdpBookItQuery/hash'), false);
});

test('robots are checked as absolute URLs, separately for each destination before a handoff', async () => {
  const calls = [];
  const airbnb = client(async url => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === '/robots.txt') return response(parsed.hostname.endsWith('.fr') ? 'User-agent: *\nDisallow: /rooms/' : 'User-agent: *\nDisallow: /s/');
    return response('<form action="https://www.airbnb.fr/v2/domain_switch/handoff"></form>');
  }, { ignoreRobotsTxt: false });
  assert.equal(await airbnb.isAllowed('https://www.airbnb.com/s/Paris/homes'), false);
  assert.equal(await airbnb.isAllowed('https://www.airbnb.com/rooms/123'), true);
  await assert.rejects(airbnb.fetchPage('https://www.airbnb.com/rooms/123'), error => error.code === 'ROBOTS_BLOCKED');
  assert.equal(calls.filter(url => url.endsWith('/robots.txt')).length, 2);
  assert.equal(calls.filter(url => url === 'https://www.airbnb.fr/rooms/123').length, 0);
});

test('explicit robots override applies to the regional target, and unavailable rules are not cached as permissive', async () => {
  const calls = [];
  const airbnb = client(async url => { calls.push(url); return response(); }, { ignoreRobotsTxt: false });
  await airbnb.fetchPage('https://www.airbnb.com/rooms/123', { ignoreRobotsTxt: true });
  assert.equal(calls.length, 1);
  let failures = 0;
  const unavailable = client(async () => { failures++; return response('Denied', 403); }, { ignoreRobotsTxt: false });
  for (let i = 0; i < 2; i++) await assert.rejects(unavailable.isAllowed('https://www.airbnb.com/rooms/123'), error => error.code === 'ROBOTS_UNAVAILABLE');
  assert.equal(failures, 2);
  for (const body of ['<script>location.href="login"</script>', '{"error":"temporarily unavailable"}', 'Temporarily unavailable']) {
    const stub = client(async () => response(body), { ignoreRobotsTxt: false });
    await assert.rejects(stub.isAllowed('https://www.airbnb.com/rooms/123'), error => error.code === 'ROBOTS_UNAVAILABLE');
  }
});

test('manual redirects reject external destinations and stop repeated handoffs', async () => {
  let calls = 0;
  const external = client(async () => { calls++; return response('', 302, { location: 'https://127.0.0.1/private' }); });
  await assert.rejects(external.fetchPage('https://www.airbnb.com/rooms/123'), error => error.code === 'INVALID_REDIRECT');
  assert.equal(calls, 1);
  calls = 0;
  const loop = client(async () => { calls++; return response('<form action="https://www.airbnb.com/v2/domain_switch/handoff"></form>'); });
  await assert.rejects(loop.fetchPage('https://www.airbnb.com/rooms/123'), error => error.code === 'REDIRECT_LOOP');
  assert.equal(calls, 1);
});

test('429 and 503 respect Retry-After; long delays are surfaced instead of retried early', async () => {
  for (const status of [429, 503]) {
    let calls = 0;
    const airbnb = client(async () => ++calls === 1 ? response('busy', status, { 'retry-after': '0' }) : response());
    await airbnb.fetchPage('https://www.airbnb.com/rooms/123');
    assert.equal(calls, 2);
  }
  let calls = 0;
  const throttled = client(async () => { calls++; return response('busy', 429, { 'retry-after': '3600' }); });
  await assert.rejects(throttled.fetchPage('https://www.airbnb.com/rooms/123', { timeoutMs: 50 }), error => error.code === 'RATE_LIMITED' && error.retryAfterMs > 3_500_000);
  assert.equal(calls, 1);
  assert.equal(retryDelayMs('2', 0, 0), 2000);
  assert.equal(retryDelayMs('999999999999999999999999999999999999999999999999', 0, 0), Number.MAX_SAFE_INTEGER);
  assert.equal(retryDelayMs('Thu, 01 Jan 1970 00:00:03 GMT', 0, 1000), 2000);
});

test('403, access challenges and unexplained short 200 pages are never retried', async () => {
  for (const [status, body, code] of [[403, 'Access denied', 'HTTP_ERROR'], [200, 'Verify you are human: CAPTCHA', 'ACCESS_CHALLENGE'], [503, '<html>Verify you are human: CAPTCHA</html>', 'ACCESS_CHALLENGE'], [429, '<html>Access denied</html>', 'ACCESS_CHALLENGE'], [200, '<html>unknown page</html>', 'UNEXPECTED_PAGE']]) {
    let calls = 0;
    const airbnb = client(async () => { calls++; return response(body, status); });
    await assert.rejects(airbnb.fetchPage('https://www.airbnb.com/rooms/123'), error => error.code === code);
    assert.equal(calls, 1);
  }
});

test('a deadline covers redirect chains and response-body reads and releases the queue', async () => {
  const started = Date.now();
  const slowRedirect = client(async url => {
    await delay(30);
    return url.endsWith('/123') ? response('', 302, { location: '/rooms/124' }) : response();
  });
  await assert.rejects(slowRedirect.fetchPage('https://www.airbnb.com/rooms/123', { timeoutMs: 45 }), error => error.code === 'TIMEOUT');
  assert.ok(Date.now() - started < 250);
  let calls = 0;
  const slowBody = client(async () => ++calls === 1
    ? { status: 200, headers: new Headers(), text: () => new Promise(() => {}) }
    : response());
  await assert.rejects(slowBody.fetchPage('https://www.airbnb.com/rooms/123', { timeoutMs: 30 }), error => error.code === 'TIMEOUT');
  assert.equal((await slowBody.fetchPage('https://www.airbnb.com/rooms/124')).html, content);
});

test('overlapping callers are paced; queueing consumes the requesting caller deadline', async () => {
  const starts = [];
  const paced = client(async () => { starts.push(Date.now()); return response(); }, { minIntervalMs: 25 });
  await Promise.all([1, 2, 3].map(id => paced.fetchPage(`https://www.airbnb.com/rooms/${id}`)));
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 20);
  assert.ok(starts[2] - starts[1] >= 20);
  let calls = 0;
  const queued = client(async () => { calls++; await delay(60); return response(); });
  const first = queued.fetchPage('https://www.airbnb.com/rooms/1', { timeoutMs: 200 });
  await assert.rejects(queued.fetchPage('https://www.airbnb.com/rooms/2', { timeoutMs: 20 }), error => error.code === 'TIMEOUT');
  await first;
  assert.equal(calls, 1);
});

test('quote text supports only the versioned asset or allowed regional Airbnb paths', async () => {
  const calls = [];
  const airbnb = client(async url => { calls.push(url); return response(url.endsWith('.js') ? 'operation metadata' : '{"data":{}}'); }, { baseUrl: 'https://www.airbnb.co.uk' });
  assert.equal(await airbnb.fetchText(asset), 'operation metadata');
  assert.equal(await airbnb.fetchText('https://www.airbnb.com/api/v3/StaysPdpBookItQuery/hash'), '{"data":{}}');
  assert.equal(calls[1], 'https://www.airbnb.com/api/v3/StaysPdpBookItQuery/hash');
  await assert.rejects(airbnb.fetchText('https://a0.muscache.com/other.js'), error => error.code === 'INVALID_ORIGIN');
  await assert.rejects(airbnb.fetchPage(asset), error => error.code === 'INVALID_ORIGIN');
  assert.equal(calls.length, 2);
});

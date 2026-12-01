import fetch, { type RequestInit, type Response } from "node-fetch";
import * as cheerio from "cheerio";
import robotsParser from "robots-parser";

// Regional domains already recognized by Gerin's listing URL parser. Keep host
// validation explicit: airbnb.example and airbnb.com.attacker.test are not Airbnb.
const AIRBNB_DOMAINS = new Set("com ca co.uk com.au co.nz co.in ie fr de es it pt nl be at ch dk no se fi is pl cz hu gr com.br mx cl com.ar co.cr com.co co.ve com.pe co.kr jp cn com.hk com.tw com.sg com.my co.id com.ph co.th co.za ae ru com.tr".split(" ").map(suffix => `airbnb.${suffix}`));
export const DEFAULT_AIRBNB_ORIGIN = "https://www.airbnb.com";
export const AIRBNB_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ACCESS_CHALLENGE = /captcha|verify (?:that )?you are human|access denied|pardon our interruption|challenge-platform/i;

export function isAirbnbUrl(value: string | URL): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^(?:www\d*|m)\./, "");
    return url.protocol === "https:" && !url.username && !url.password && !url.port && AIRBNB_DOMAINS.has(host);
  } catch { return false; }
}

export function normalizeAirbnbBaseUrl(value?: string): string {
  if (value === undefined || !value.trim()) return DEFAULT_AIRBNB_ORIGIN;
  if (!isAirbnbUrl(value.trim())) throw new Error("AIRBNB_BASE_URL must use HTTPS on a recognized Airbnb website");
  return new URL(value.trim()).origin;
}

export function isQuoteAssetUrl(value: string | URL): boolean {
  try {
    const url = new URL(value);
    return url.origin === "https://a0.muscache.com" && !url.username && !url.password && !url.search && !url.hash &&
      /^\/airbnb\/static\/packages\/web\/.+\/PdpPlatformRoute\.[a-zA-Z0-9]+\.js$/.test(url.pathname);
  } catch { return false; }
}

export function isReviewAssetUrl(value: string | URL): boolean {
  try {
    const raw = value.toString();
    if (/(?:\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|[?#]|$)/i.test(raw)) return false;
    const url = new URL(value);
    if (url.origin !== "https://a0.muscache.com" || url.username || url.password || url.search || url.hash) return false;
    const locale = "(?:common|[a-z]{2}(?:-[A-Za-z]{2,4})?)";
    const asset = "(?:airmetro/browser/asyncRequire|gp-stays-pdp-sections/migrated-sections/ReviewsSection/ReviewsSection(?:\\.prepare)?)";
    return new RegExp(`^/airbnb/static/packages/web/${locale}/frontend/${asset}\\.[a-f0-9]{6,64}\\.js$`).test(url.pathname);
  } catch { return false; }
}

function isOperationAssetUrl(value: string | URL): boolean {
  return isQuoteAssetUrl(value) || isReviewAssetUrl(value);
}

// Adapted from upstream #61/#65 and Daniel's regional recovery. A handoff is
// detected before short-page diagnostics, not mistaken for a transient block.
export function detectAirbnbHandoff(html: string): string | null {
  if (html.length > 8192 || html.includes("data-deferred-state-0")) return null;
  const $ = cheerio.load(html);
  for (const form of $("form[action]").toArray()) {
    const action = $(form).attr("action")!;
    if (!isAirbnbUrl(action)) continue;
    const url = new URL(action);
    if (url.pathname === "/v2/domain_switch/handoff") return url.origin;
  }
  return null;
}

export class AirbnbNetworkError extends Error {
  constructor(public code: string, message: string, public status?: number, public retryAfterMs?: number) {
    super(message);
    this.name = "AirbnbNetworkError";
  }
}

export function retryDelayMs(value: string | null, attempt: number, now = Date.now()): number {
  if (value !== null && value.trim()) {
    if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
      const seconds = Number(value);
      return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(seconds * 1000));
    }
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return Math.min(5000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type RequestOptions = { timeoutMs?: number; ignoreRobotsTxt?: boolean; headers?: Record<string, string> };
type Budget = { signal: AbortSignal; deadline: number; timeoutMs: number };
type Reply = { text: string; status: number; headers: Response["headers"] };

function bounded(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  return value;
}

function timeoutError(budget: Budget): AirbnbNetworkError {
  return new AirbnbNetworkError("TIMEOUT", `Airbnb request timed out after ${budget.timeoutMs}ms, including queueing and retries`);
}

function remaining(budget: Budget): number {
  const left = budget.deadline - Date.now();
  if (budget.signal.aborted || left <= 0) throw timeoutError(budget);
  return left;
}

function abortable<T>(promise: Promise<T>, budget: Budget): Promise<T> {
  if (budget.signal.aborted) return Promise.reject(timeoutError(budget));
  return new Promise((resolve, reject) => {
    const aborted = () => { cleanup(); reject(timeoutError(budget)); };
    const cleanup = () => budget.signal.removeEventListener("abort", aborted);
    budget.signal.addEventListener("abort", aborted, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

async function waitUntil(timestamp: number, budget: Budget): Promise<void> {
  const delay = Math.max(0, timestamp - Date.now());
  if (delay >= remaining(budget)) throw timeoutError(budget);
  if (delay === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve, delay); }), budget);
  } finally { clearTimeout(timer); }
}

/**
 * One shared client should serve search, details and dated quotes. Startup is
 * offline. Each operation's deadline includes robots, pacing, redirects, retry
 * delays and response bodies. Only robots rules are cached here.
 */
export function createAirbnbClient(options: {
  baseUrl?: string;
  ignoreRobotsTxt?: boolean;
  minIntervalMs?: number;
  maxRetries?: number;
  fetcher?: Fetcher;
} = {}) {
  const initialOrigin = normalizeAirbnbBaseUrl(options.baseUrl);
  let activeOrigin = initialOrigin;
  const minIntervalMs = bounded(options.minIntervalMs ?? 1200, "AIRBNB_MIN_REQUEST_INTERVAL_MS", 0, 10000);
  const maxRetries = bounded(options.maxRetries ?? 2, "AIRBNB_MAX_RETRIES", 0, 5);
  if (!Number.isInteger(maxRetries)) throw new Error("AIRBNB_MAX_RETRIES must be a whole number");
  const fetcher = options.fetcher ?? fetch;
  let nextRequestAt = 0;
  let queue: Promise<void> = Promise.resolve();
  const robots = new Map<string, { expires: number; policy: Promise<ReturnType<typeof robotsParser>> }>();

  function checkedAirbnbUrl(value: string | URL): URL {
    const url = new URL(value);
    if (!isAirbnbUrl(url)) throw new AirbnbNetworkError("INVALID_ORIGIN", "Airbnb request must use a recognized HTTPS Airbnb website");
    return url;
  }

  function resolveUrl(value: string | URL): URL {
    const url = checkedAirbnbUrl(value);
    if (url.origin === DEFAULT_AIRBNB_ORIGIN || url.origin === initialOrigin) {
      const origin = new URL(activeOrigin);
      url.host = origin.host;
    }
    return url;
  }

  async function withBudget<T>(settings: RequestOptions, work: (budget: Budget) => Promise<T>): Promise<T> {
    const timeoutMs = bounded(settings.timeoutMs ?? 30000, "timeoutMs", 1, 60000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const budget = { signal: controller.signal, deadline: Date.now() + timeoutMs, timeoutMs };
    try { return await abortable(work(budget), budget); }
    finally { clearTimeout(timer); }
  }

  async function request(url: URL, budget: Budget, headers: Record<string, string> = {}): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      const run = queue.then(async () => {
        await waitUntil(nextRequestAt, budget);
        remaining(budget);
        // Reserve before awaiting the response so overlapping callers cannot burst.
        nextRequestAt = Date.now() + minIntervalMs;
        const response = await abortable(fetcher(url.href, {
          headers: {
            "User-Agent": AIRBNB_USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": "text/html,application/json,text/plain,*/*",
            ...headers,
          },
          signal: budget.signal,
          redirect: "manual",
          size: 5 * 1024 * 1024,
        }), budget);
        const text = await abortable(response.text(), budget);
        if (response.status === 429 || response.status === 503) {
          nextRequestAt = Math.max(nextRequestAt, Date.now() + retryDelayMs(response.headers.get("retry-after"), attempt));
        }
        return { status: response.status, headers: response.headers, text };
      });
      queue = run.then(() => undefined, () => undefined);
      const reply = await abortable(run, budget);
      if (reply.status !== 429 && reply.status !== 503) return reply;
      if (ACCESS_CHALLENGE.test(reply.text)) {
        throw new AirbnbNetworkError("ACCESS_CHALLENGE", "Airbnb returned an access challenge; automatic requests have stopped", reply.status);
      }
      const delay = Math.max(0, nextRequestAt - Date.now());
      if (attempt >= maxRetries || delay >= remaining(budget)) {
        throw new AirbnbNetworkError("RATE_LIMITED", `Airbnb rate limited this request (HTTP ${reply.status}); retry after the provider's delay`, reply.status, delay);
      }
    }
  }

  function redirected(url: URL, reply: Reply, allowAsset: boolean): URL | null {
    if (![301, 302, 303, 307, 308].includes(reply.status)) return null;
    const location = reply.headers.get("location");
    if (!location) throw new AirbnbNetworkError("INVALID_REDIRECT", "Airbnb returned a redirect without a destination", reply.status);
    const next = new URL(location, url);
    const allowed = isAirbnbUrl(url) ? isAirbnbUrl(next) : allowAsset && isOperationAssetUrl(next);
    if (!allowed) throw new AirbnbNetworkError("INVALID_REDIRECT", "Airbnb redirected outside its supported HTTPS origins");
    return next;
  }

  async function loadRobots(origin: string, budget: Budget) {
    let url = new URL("/robots.txt", origin);
    const visited = new Set<string>();
    for (let redirects = 0; redirects <= 4; redirects++) {
      if (visited.has(url.href)) throw new AirbnbNetworkError("REDIRECT_LOOP", "Airbnb robots.txt entered a redirect loop");
      visited.add(url.href);
      const reply = await request(url, budget);
      const next = redirected(url, reply, false);
      if (next) { url = next; continue; }
      if (reply.status === 404 || reply.status === 410) return robotsParser(`${origin}/robots.txt`, "");
      const rules = reply.text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith("#"));
      const looksLikeRobots = rules.length === 0 || rules.some(line => /^\s*(?:user-agent|allow|disallow|sitemap|crawl-delay|host|clean-param|request-rate|visit-time)\s*:/i.test(line));
      if (reply.status !== 200 || /<!doctype|<(?:html|head|body|form|script|meta)\b/i.test(reply.text) || !looksLikeRobots) {
        throw new AirbnbNetworkError("ROBOTS_UNAVAILABLE", "Airbnb robots.txt could not be verified", reply.status);
      }
      return robotsParser(`${origin}/robots.txt`, reply.text);
    }
    throw new AirbnbNetworkError("REDIRECT_LOOP", "Airbnb robots.txt exceeded the redirect limit");
  }

  async function allowed(url: URL, budget: Budget, override = false): Promise<boolean> {
    if (options.ignoreRobotsTxt || override) return true;
    let entry = robots.get(url.origin);
    if (!entry || entry.expires <= Date.now()) {
      const policy = loadRobots(url.origin, budget);
      entry = { expires: Date.now() + 30 * 60 * 1000, policy };
      robots.set(url.origin, entry);
      // Failed retrievals are not cached as an empty, permissive robots policy.
      policy.catch(() => { if (robots.get(url.origin)?.policy === policy) robots.delete(url.origin); });
    }
    const policy = await abortable(entry.policy, budget);
    return policy.isAllowed(url.href, AIRBNB_USER_AGENT) !== false;
  }

  async function resource(value: string | URL, settings: RequestOptions, page: boolean, budget: Budget) {
    // A quote URL already records the origin that served its listing. A different
    // concurrent page request may update activeOrigin, but must not reroute it.
    let url = page && isAirbnbUrl(value) ? resolveUrl(value) : new URL(value);
    if (!isAirbnbUrl(url) && (page || !isOperationAssetUrl(url))) {
      throw new AirbnbNetworkError("INVALID_ORIGIN", "Only Airbnb pages and versioned public quote/review operation assets are supported");
    }
    const visited = new Set<string>();
    for (let redirects = 0; redirects <= 4; redirects++) {
      if (visited.has(url.href)) throw new AirbnbNetworkError("REDIRECT_LOOP", "Airbnb repeated a regional handoff or redirect; set AIRBNB_BASE_URL to the matching regional website");
      visited.add(url.href);
      if (isAirbnbUrl(url) && !await allowed(url, budget, settings.ignoreRobotsTxt)) {
        throw new AirbnbNetworkError("ROBOTS_BLOCKED", "Airbnb robots.txt disallows this URL; use ignoreRobotsText or IGNORE_ROBOTS_TXT only when an override is intended");
      }
      const reply = await request(url, budget, settings.headers);
      const next = redirected(url, reply, !page);
      if (next) { url = next; continue; }
      if (reply.status < 200 || reply.status >= 300) {
        throw new AirbnbNetworkError("HTTP_ERROR", `Airbnb request failed (HTTP ${reply.status})`, reply.status);
      }
      const handoff = isAirbnbUrl(url) ? detectAirbnbHandoff(reply.text) : null;
      if (handoff) {
        const target = new URL(handoff);
        url.host = target.host;
        continue;
      }
      if (page && !reply.text.includes("data-deferred-state-0")) {
        const challenge = ACCESS_CHALLENGE.test(reply.text);
        throw new AirbnbNetworkError(challenge ? "ACCESS_CHALLENGE" : "UNEXPECTED_PAGE", challenge
          ? "Airbnb returned an access challenge; automatic requests have stopped"
          : `Airbnb returned a page without listing/search data (${Buffer.byteLength(reply.text)} bytes); its response or page structure may have changed`);
      }
      if (page) activeOrigin = url.origin;
      return { html: reply.text, url: url.href };
    }
    throw new AirbnbNetworkError("REDIRECT_LOOP", "Airbnb exceeded the regional handoff or redirect limit");
  }

  return {
    get baseUrl() { return activeOrigin; },
    resolveUrl,
    isAllowed(value: string | URL, settings: RequestOptions = {}) {
      return withBudget(settings, budget => allowed(checkedAirbnbUrl(value), budget, settings.ignoreRobotsTxt));
    },
    fetchPage(value: string | URL, settings: RequestOptions = {}) {
      return withBudget(settings, budget => resource(value, settings, true, budget));
    },
    fetchText(value: string | URL, settings: RequestOptions = {}) {
      return withBudget(settings, async budget => (await resource(value, settings, false, budget)).html);
    },
  };
}

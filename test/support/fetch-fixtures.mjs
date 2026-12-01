import { readFileSync, appendFileSync } from "node:fs";
import { Response } from "node-fetch";
export * from "node-fetch";

const fixtureFile = process.env.MCP_TEST_FETCH_FIXTURE;
const logFile = process.env.MCP_TEST_FETCH_LOG;
if (!fixtureFile || !logFile) throw new Error("Fetch fixtures require a fixture file and request log");
const { routes } = JSON.parse(readFileSync(fixtureFile, "utf8"));

export default async function fixtureFetch(input, init = {}) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  appendFileSync(logFile, `${JSON.stringify({ url: url.href, method: init.method ?? "GET" })}\n`);
  if (init.signal?.aborted) throw new Error("Fixture request was aborted");
  const route = routes.find(candidate => candidate.origin === url.origin && candidate.pathname === url.pathname &&
    Object.entries(candidate.query ?? {}).every(([key, value]) => url.searchParams.get(key) === value));
  // Never fall through to a real network request, including geocoders and assets.
  if (!route) throw new Error(`Unexpected fixture fetch: ${url.href}`);
  return new Response(route.body ?? "", { status: route.status ?? 200, headers: route.headers ?? {} });
}

import test from "node:test";
import assert from "node:assert/strict";
import { createGeocoder, pickBestPhotonFeature, NominatimThrottle } from "./dist/geocoding.js";

const feature = (type, name, extent) => ({ properties: { type, name, extent } });
const city = feature("city", "Paris", [2, 49, 3, 48]);
const noDelay = () => new NominatimThrottle(() => 0, async () => {});

test("Photon keeps relevance order rather than promoting a state over the city", () => {
  const state = feature("state", "Less relevant state", [0, 60, 40, 20]);
  assert.equal(pickBestPhotonFeature([city, state]), city);
  assert.equal(pickBestPhotonFeature([feature("house", "House"), city, state]), city);
  assert.equal(pickBestPhotonFeature([null, city]), city);
  assert.equal(pickBestPhotonFeature(null), null);
});

test("geocoder preserves bounding-box padding and clamps world boundaries", async () => {
  const geocode = createGeocoder({ version: "test", fetchJson: async () => ({ features: [city] }) });
  assert.deepEqual(await geocode("Paris"), {
    sw_lat: "47.7500000", ne_lat: "49.2500000", sw_lng: "1.7500000", ne_lng: "3.2500000", displayName: "Paris",
  });
  const poles = createGeocoder({ version: "test", fetchJson: async () => ({ features: [feature("country", "World", [-180, 90, 180, -90])] }) });
  assert.deepEqual(await poles("World"), {
    sw_lat: "-90.0000000", ne_lat: "90.0000000", sw_lng: "-180.0000000", ne_lng: "180.0000000", displayName: "World",
  });
});

test("best Photon result without extent falls back instead of using a weaker result", async () => {
  const calls = [];
  const geocode = createGeocoder({
    version: "test", throttle: noDelay(),
    fetchJson: async (url, headers) => {
      calls.push(url);
      assert.match(headers["User-Agent"], /mcp-server-airbnb\/test.*todaysday/);
      return url.includes("photon")
        ? { features: [feature("city", "Paris"), feature("state", "Wrong region", [0, 60, 40, 20])] }
        : [{ boundingbox: ["48", "49", "2", "3"], display_name: "Paris, France" }];
    },
  });
  const result = await geocode("Paris");
  assert.equal(calls.length, 2);
  assert.match(calls[1], /nominatim/);
  assert.equal(result.displayName, "Paris");
  assert.equal(result.sw_lng, "1.7500000");
});

test("malformed geocoder boxes never become NaN or inverted bounds", async () => {
  for (const extent of [[2, NaN, 3, 48], [3, 49, 2, 48], [2, 48, 3, 49], [2, 100, 3, 48], ["2", 49, 3, 48]]) {
    let calls = 0;
    const geocode = createGeocoder({
      version: "test", throttle: noDelay(), fetchJson: async url => {
        calls++;
        return url.includes("photon") ? { features: [feature("city", "Bad box", extent)] } : [{ boundingbox: ["", "49", "2", "3"] }];
      },
    });
    assert.equal(await geocode("Paris"), null);
    assert.equal(calls, 2);
  }
});

test("geocode cache is normalized, bounded, expiring, and protects stored values", async () => {
  let time = 0;
  let calls = 0;
  const geocode = createGeocoder({
    version: "test", now: () => time, cacheTtlMs: 100, cacheMaxEntries: 2,
    fetchJson: async () => { calls++; return { features: [city] }; },
  });
  const first = await geocode(" Paris ");
  first.sw_lat = "corrupted";
  assert.equal((await geocode("PARIS")).sw_lat, "47.7500000");
  assert.equal(calls, 1);
  await geocode("London");
  await geocode("Berlin");
  await geocode("Paris");
  assert.equal(calls, 4, "oldest cached location is evicted at capacity");
  time = 100;
  await geocode("Paris");
  assert.equal(calls, 5, "expired location is fetched again");
});

test("concurrent identical geocodes share one lookup; failures are not cached", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const geocode = createGeocoder({ version: "test", fetchJson: async () => { calls++; await gate; return { features: [city] }; } });
  const a = geocode("Paris");
  const b = geocode("PARIS");
  release();
  assert.deepEqual(await a, await b);
  assert.equal(calls, 1);
  let failedCalls = 0;
  const broken = createGeocoder({ version: "test", throttle: noDelay(), fetchJson: async () => { failedCalls++; throw new Error("Unavailable"); } });
  assert.equal(await broken("Paris"), null);
  assert.equal(await broken("Paris"), null);
  assert.equal(failedCalls, 4);
});

test("Nominatim starts stay spaced even after a delayed timer; failures release the queue", async () => {
  let time = 0;
  const waits = [];
  const starts = [];
  const throttle = new NominatimThrottle(() => time, async delay => {
    waits.push(delay);
    time += delay + 2000;
  });
  const requests = [1, 2, 3].map(id => throttle.run(async () => { starts.push(time); return id; }));
  assert.deepEqual(await Promise.all(requests), [1, 2, 3]);
  assert.deepEqual(waits, [1100, 1100]);
  assert.ok(starts.every((value, i) => i === 0 || value - starts[i - 1] >= 1100));
  await assert.rejects(throttle.run(async () => { throw new Error("request failed"); }), /request failed/);
  assert.equal(await throttle.run(async () => "recovered"), "recovered");
});

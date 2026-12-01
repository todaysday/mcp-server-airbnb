import test from "node:test";
import assert from "node:assert/strict";
import { extractSearchPhotos, MAX_SEARCH_PHOTOS } from "./dist/search-photos.js";
import { compactEnrichedSearchResult } from "./dist/search-output.js";

const img = id => `https://a0.muscache.com/im/pictures/fixture-${id}.jpg?im_w=720`;

test("search photos preserve cover order and captions, deduplicate and cap at six", () => {
  const raw = { contextualPictures: [
    { picture: img("cover"), caption: "  Waterfront balcony  " },
    { picture: img("cover"), caption: "Duplicate rendition" },
    { picture: img("bed"), caption: { localizedStringWithTranslationPreference: "Bedroom" } },
    { picture: img("kitchen"), caption: { localizedString: "Kitchen" } },
    null,
    ...Array.from({ length: 8 }, (_, index) => ({ picture: img(index), caption: null })),
  ] };
  const result = extractSearchPhotos(raw);
  assert.equal(result.photos.length, MAX_SEARCH_PHOTOS);
  assert.equal(MAX_SEARCH_PHOTOS, 6);
  assert.deepEqual(result.photos.slice(0, 3), [
    { url: img("cover"), caption: "Waterfront balcony" },
    { url: img("bed"), caption: "Bedroom" },
    { url: img("kitchen"), caption: "Kitchen" },
  ]);
  assert.equal(result.photos[5].url, img(2));
  assert.equal(result.photoCount, undefined, "preview array length is not a listing total");
});

test("search photo projection rejects non-web URLs and never serializes caption objects", () => {
  const invalid = [null, 42, "", "/relative.jpg", "data:image/png;base64,abc", "javascript:alert(1)", "file:///image.jpg", "http-evil://host/image.jpg", "https://user:secret@example.com/image.jpg"];
  const result = extractSearchPhotos({ contextualPictures: [
    ...invalid.map(picture => ({ picture })),
    { picture: img("safe"), caption: { unknown: "Do not stringify" } },
    { picture: "http://images.example.com/photo.jpg", caption: "x".repeat(1000) },
  ] });
  assert.deepEqual(result.photos[0], { url: img("safe") });
  assert.equal(result.photos.length, 2);
  assert.equal(result.photos[1].caption.length, 500);
  for (const input of [null, {}, { contextualPictures: "not-an-array" }]) assert.deepEqual(extractSearchPhotos(input), { photos: [] });
});

test("photoCount is preserved only from explicit consistent provider metadata", () => {
  const contextualPictures = Array.from({ length: 8 }, (_, index) => ({ picture: img(index) }));
  const counted = extractSearchPhotos({ contextualPictures, photoCount: 27 });
  assert.equal(counted.photos.length, 6);
  assert.equal(counted.photoCount, 27);
  for (const photoCount of [undefined, null, "27", -1, 1.5, 6, Infinity, NaN]) {
    assert.equal(extractSearchPhotos({ contextualPictures, photoCount }).photoCount, undefined);
  }
  assert.deepEqual(extractSearchPhotos({ contextualPictures: [], photoCount: 0 }), { photos: [], photoCount: 0 });
});

test("photo arrays and original count survive compact output with quote and filter semantics", () => {
  const photos = extractSearchPhotos({ contextualPictures: [{ picture: img("cover"), caption: "Cover" }], photoCount: 18 });
  const raw = {
    id: "123", demandStayListing: { id: Buffer.from("DemandStayListing:123").toString("base64") },
    url: "https://www.airbnb.com/rooms/123?check_in=2027-01-01&check_out=2027-01-04",
    pricing: { stayTotal: 480, datesMatchPrice: true },
    amenityMatch: { requested: ["pool"], relaxed: ["pool"] },
    ...photos,
  };
  const compact = compactEnrichedSearchResult(raw, "https://www.airbnb.com");
  assert.deepEqual(compact.photos, photos.photos);
  assert.equal(compact.photoCount, 18);
  assert.equal(compact.url, raw.url);
  assert.deepEqual(compact.pricing, raw.pricing);
  assert.deepEqual(compact.amenityMatch, raw.amenityMatch);
});

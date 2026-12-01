// Adapted from scm007/mcp-server-airbnb (MIT),
// 6b2d2a03916dbb3e27603a99cba443fe38c22d45: keep search images outside the UI
// flattening pipeline so callers receive a bounded array in provider order.

export const MAX_SEARCH_PHOTOS = 6;

export type SearchPhoto = { url: string; caption?: string };
export type SearchPhotos = { photos: SearchPhoto[]; photoCount?: number };

function imageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 8192) return undefined;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
    return url.href;
  } catch { return undefined; }
}

function captionText(value: any): string | undefined {
  const text = typeof value === "string" ? value
    : value?.localizedStringWithTranslationPreference ?? value?.localizedString;
  return typeof text === "string" && text.trim() ? text.trim().slice(0, 500) : undefined;
}

/**
 * Project only images actually supplied with this search card. The array may be
 * a small preview of the listing gallery; its length is not the listing's total.
 * Preserve an explicit provider photoCount only when it is a consistent integer.
 */
export function extractSearchPhotos(raw: any): SearchPhotos {
  const pictures = Array.isArray(raw?.contextualPictures) ? raw.contextualPictures : [];
  const photos: SearchPhoto[] = [];
  const seen = new Set<string>();
  for (const picture of pictures) {
    const url = imageUrl(picture?.picture);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (photos.length >= MAX_SEARCH_PHOTOS) continue;
    const caption = captionText(picture?.caption);
    photos.push({ url, ...(caption ? { caption } : {}) });
  }
  const count = raw?.photoCount;
  const hasCount = typeof count === "number" && Number.isSafeInteger(count) && count >= seen.size;
  return { photos, ...(hasCount ? { photoCount: count } : {}) };
}

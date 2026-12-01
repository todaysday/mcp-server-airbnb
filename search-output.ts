import { compactSearchResult } from "./util.js";

/**
 * Compact only Airbnb's UI containers. Keep every enrichment, including explicit
 * null/false values, verified date context, filter signals and the dated URL.
 * Call after filtering, pagination and sorting, never on their intermediate rows.
 */
export function compactEnrichedSearchResult(raw: any, baseUrl: string): any {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const {
    demandStayListing, structuredDisplayPrice, structuredContent,
    avgRatingA11yLabel, __typename, ...enriched
  } = raw;
  const result = { ...compactSearchResult(raw, baseUrl, raw.priceBreakdown), ...enriched };
  // Numeric rating (including null for unknown) is part of Gerin's filtering
  // contract. Keep the display label separately rather than replacing that value.
  if (Object.prototype.hasOwnProperty.call(raw, "rating") && typeof avgRatingA11yLabel === "string" && avgRatingA11yLabel) {
    result.ratingLabel = avgRatingA11yLabel;
  }
  return result;
}

export function compactSearchOutput(output: any, baseUrl: string): any {
  if (!output || typeof output !== "object" || !Array.isArray(output.searchResults)) return output;
  return { ...output, searchResults: output.searchResults.map((row: any) => compactEnrichedSearchResult(row, baseUrl)) };
}

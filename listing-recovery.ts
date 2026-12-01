import {
  extractAmenities, extractCancellationPolicies, extractHighlights, extractHostInfo,
  extractHouseRules, extractLocationCoordinate, extractMediaTour, extractOccupancy,
  findBookingPrefetchData, findListingSectionData, findNodeLocation, findPdpPresentation,
  flattenArraysInObject, keyAmenityGroups, localizedString, pickBySchema, recoverLocationSection
} from "./util.js";

/** Recover only missing content; a partial source section can still hold useful facts. */
export function mergeRecoveredFields(source: any, recovered: any): any {
  if (source == null || source === "" || (Array.isArray(source) && source.length === 0)) return recovered ?? source;
  if (!source || typeof source !== "object" || Array.isArray(source)) return source;
  if (!recovered || typeof recovered !== "object" || Array.isArray(recovered)) return source;
  const result = { ...source };
  for (const [key, value] of Object.entries(recovered)) {
    result[key] = mergeRecoveredFields(source[key], value);
  }
  return result;
}

// UGC recovery adapted from danielk-am/mcp-server-airbnb (MIT), 1fe1771/79c26a1,
// as integrated by travisw84/mcp-server-airbnb (MIT), d0fcd0d.
export function extractDescription(pdp: any): any | null {
  const htmlText = localizedString(pdp?.descriptions?.longDescriptionHtml)
    ?? localizedString(pdp?.descriptions?.shortDescriptionHtml);
  return htmlText ? { htmlDescription: { htmlText } } : null;
}

export function extractPdpRules(pdp: any): any | null {
  const groups = pdp?.rules?.groupItems;
  if (!Array.isArray(groups)) return null;
  const houseRulesSections = groups.map((group: any) => ({
    title: localizedString(group?.title) ?? "House rules",
    items: (Array.isArray(group?.items) ? group.items : []).flatMap((item: any) => {
      const title = localizedString(item?.title);
      const description = localizedString(item?.description);
      return title ? [description ? `${title}: ${description}` : title] : [];
    })
  })).filter((group: any) => group.items.length);
  return houseRulesSections.length ? { houseRulesSections } : null;
}

export const reviewAggregateSchema = {
  overallRating: true, overallCount: true, isGuestFavorite: true,
  ratings: { categoryType: true, localizedRating: true, label: true, percentage: true },
  ratingDistribution: { label: true, percentage: true, starCount: true }
};

export function extractReviewAggregates(section: any): any | null {
  if (!section || typeof section !== "object" || Array.isArray(section)) return null;
  const picked = pickBySchema(section, reviewAggregateSchema);
  return Object.values(picked).some(value => value != null) ? picked : null;
}

/**
 * Enrich the legacy `details` array without changing its flat section contract.
 * Structured listing and dated booking data remain independent of this projection.
 */
export function recoverListingDetails(clientData: any, details: any[], listingId?: string): any[] {
  const pdp = findPdpPresentation(clientData, listingId);
  const rawSections = findListingSectionData(clientData, listingId, data => Array.isArray(data.sections))?.sections ?? [];
  const section = (id: string) => rawSections.find((item: any) => item?.sectionId === id)?.section;
  const recovered: Record<string, any> = {
    AMENITIES_DEFAULT: extractAmenities(pdp),
    HIGHLIGHTS_DEFAULT: extractHighlights(pdp),
    DESCRIPTION_DEFAULT: extractDescription(pdp),
    POLICIES_DEFAULT: mergeRecoveredFields(extractHouseRules(section("POLICIES_DEFAULT")), extractPdpRules(pdp)),
    REVIEWS_DEFAULT: extractReviewAggregates(section("REVIEWS_DEFAULT")),
    OCCUPANCY: extractOccupancy(pdp),
    CANCELLATION_POLICY: extractCancellationPolicies(findBookingPrefetchData(clientData, listingId)),
    HOST: extractHostInfo(pdp),
    PHOTO_TOUR: extractMediaTour(pdp?.mediaTour),
    SLEEPING_ARRANGEMENTS_TOUR: extractMediaTour(pdp?.sleepingArrangements),
    BATHROOMS_TOUR: extractMediaTour(pdp?.bathroomsTour)
  };

  let result = Array.isArray(details) ? details.slice() : [];
  for (const [id, value] of Object.entries(recovered)) {
    if (!value) continue;
    const projected = flattenArraysInObject(keyAmenityGroups(value));
    const existing = result.findIndex(item => item?.id === id);
    if (existing < 0) result.push({ id, ...projected });
    else result[existing] = mergeRecoveredFields(result[existing], projected);
  }
  result = recoverLocationSection(result, extractLocationCoordinate(findNodeLocation(clientData, listingId)));
  return result;
}

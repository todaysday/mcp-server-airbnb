// Base mappings verified by Gerin against Airbnb's filter labels on 2026-11-15;
// accessibility and waterfront additions adapted from sansomsocute's filter catalog.
// These are search filter IDs, which can differ from listing-detail amenity IDs.
export type AmenityFilter = {
  id: string;
  label: string;
  description: string;
  /** Most filters are numeric amenities; waterfront is a knowledge-graph tag. */
  queryParameter?: "amenities[]" | "kg_and_tags[]";
};

export const AMENITIES: Record<string, AmenityFilter> = {
  wifi: { id: "4", label: "Wi-Fi", description: "Wireless internet access. Check listing details for speed and coverage." },
  kitchen: { id: "8", label: "Kitchen", description: "Access to a kitchen. Equipment and whether it is shared vary by listing." },
  washer: { id: "33", label: "Washer", description: "Access to a washing machine. Check its location, shared access, and any fees." },
  dryer: { id: "34", label: "Dryer", description: "Access to a clothes dryer. Check its location, shared access, and any fees." },
  air_conditioning: { id: "5", label: "Air conditioning", description: "Air conditioning is listed. Check which rooms it covers." },
  heating: { id: "30", label: "Heating", description: "Heating is listed. Check the type and rooms covered." },
  dedicated_workspace: { id: "47", label: "Dedicated workspace", description: "A space intended for working. Check the desk, seating, and privacy." },
  tv: { id: "58", label: "TV", description: "A television is available. Channels and streaming subscriptions vary." },
  hair_dryer: { id: "45", label: "Hair dryer", description: "A hair dryer is listed among the amenities." },
  iron: { id: "46", label: "Iron", description: "A clothes iron is listed among the amenities." },
  pool: { id: "7", label: "Pool", description: "Access to a pool, which may be shared. Check seasonal availability, heating, and access hours." },
  hot_tub: { id: "25", label: "Hot tub", description: "Access to a hot tub, which may be shared. Check availability and access rules." },
  free_parking: { id: "9", label: "Free parking", description: "Free parking is listed. Check location, space availability, and vehicle restrictions." },
  ev_charger: { id: "97", label: "EV charger", description: "EV charging is listed. Check connector compatibility, charging speed, access, and fees." },
  crib: { id: "286", label: "Crib", description: "A crib is listed. Check its type and whether it must be requested." },
  king_bed: { id: "1000", label: "King bed", description: "A king bed is listed. Check the sleeping arrangements and room assignment." },
  gym: { id: "15", label: "Gym", description: "Access to a gym, which may be shared. Check equipment, access hours, and fees." },
  bbq_grill: { id: "99", label: "BBQ grill", description: "Access to a barbecue grill. Check fuel, shared access, and usage rules." },
  breakfast: { id: "16", label: "Breakfast", description: "Breakfast is listed. Check what is provided and when it is available." },
  indoor_fireplace: { id: "27", label: "Indoor fireplace", description: "An indoor fireplace is listed. Check its type, fuel, and usage rules." },
  self_check_in: { id: "51", label: "Self check-in", description: "Check-in without an in-person handoff is listed. Follow the host's access instructions and check-in times." },
  smoking_allowed: { id: "11", label: "Smoking allowed", description: "Smoking is permitted in some capacity. Check house rules for designated areas and restrictions." },
  smoke_alarm: { id: "35", label: "Smoke alarm", description: "The host lists a smoke alarm; this filter is not an independent verification of its condition." },
  carbon_monoxide_alarm: { id: "36", label: "Carbon monoxide alarm", description: "The host lists a carbon monoxide alarm; this filter is not an independent verification of its condition." },
  waterfront: { id: "Tag:686", queryParameter: "kg_and_tags[]", label: "Waterfront", description: "The waterfront search category is requested. Check listing details for the type of water, distance, and access." },
  step_free_access: { id: "110", label: "Step-free guest access", description: "The host lists step-free guest access. Check the accessibility photos and the full route to the entrance." },
  wide_guest_entrance: { id: "111", label: "Wide guest entrance", description: "The host lists a guest entrance wider than 32 inches (81 cm). Check measurements and accessibility photos." },
  disabled_parking: { id: "114", label: "Accessible parking", description: "The host lists an accessible parking space. Check its width, distance to the entrance, and access route." },
  step_free_bedroom: { id: "115", label: "Step-free bedroom access", description: "The host lists step-free access to a bedroom. Check which bedroom and the route from the entrance." },
  wide_bedroom_entrance: { id: "116", label: "Wide bedroom entrance", description: "The host lists a bedroom entrance wider than 32 inches (81 cm). Check the room and exact measurements." },
  step_free_bathroom: { id: "120", label: "Step-free bathroom access", description: "The host lists step-free access to a bathroom. Check the room and the route from the entrance." },
  wide_bathroom_entrance: { id: "121", label: "Wide bathroom entrance", description: "The host lists a bathroom entrance wider than 32 inches (81 cm). Check the room and exact measurements." },
  ceiling_or_mobile_hoist: { id: "291", label: "Ceiling or mobile hoist", description: "The host lists a ceiling or mobile hoist. Confirm its location, compatibility, and availability with the host." },
  shower_grab_bar: { id: "294", label: "Shower grab bar", description: "The host lists a shower grab bar. Check its position and accessibility photos." },
  toilet_grab_bar: { id: "295", label: "Toilet grab bar", description: "The host lists a toilet grab bar. Check its position and accessibility photos." },
  step_free_shower: { id: "296", label: "Step-free shower", description: "The host lists a step-free shower. Check the entry width, floor, and accessibility photos." },
  shower_or_bath_chair: { id: "297", label: "Shower or bath chair", description: "The host lists a shower or bath chair. Confirm its type, dimensions, and availability with the host." },
};

// Retained for catalog/schema compatibility. Use applyAmenityFilters when building
// URLs so nonnumeric filters use their declared query parameter.
export const AMENITY_IDS: Record<string, string> = Object.fromEntries(
  Object.entries(AMENITIES).map(([name, { id }]) => [name, id])
);

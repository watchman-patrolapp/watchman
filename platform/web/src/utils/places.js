import { supabase } from "../supabase/client";
import { friendlyError } from "./friendlyError";
import { isRpcNotFoundError } from "./isRpcNotFound";
import { loadActiveCountries } from "./countries";
import {
  normalizeCityResults,
  normalizeHomeArea,
  normalizeMySuburbRequests,
  normalizeRegisteredCity,
  normalizeSuburbSuggestions,
  normalizeWatchList,
  shouldSearchPlaces,
} from "./placesView";

export { loadActiveCountries };

export const PLACES_NOT_READY_MESSAGE =
  "City search isn't available yet. Please try again a little later.";

/** Error with a member-safe message in `.friendly` (friendlyError reads it). */
function placesFailure(error, fallback) {
  const out = new Error("places request failed");
  out.friendly = isRpcNotFoundError(error) ? PLACES_NOT_READY_MESSAGE : friendlyError(error, fallback);
  out.notReady = isRpcNotFoundError(error);
  return out;
}

async function rpc(name, args, fallback) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw placesFailure(error, fallback);
  return data;
}

export async function searchCities(query, limit = 10, countryIso2 = "ZA") {
  if (!shouldSearchPlaces(query)) return [];
  const data = await rpc(
    "search_cities",
    {
      p_q: String(query).slice(0, 80),
      p_limit: limit,
      p_country_iso2: countryIso2 ? String(countryIso2).trim().toUpperCase() : "ZA",
    },
    "Couldn't search cities. Please try again."
  );
  return normalizeCityResults(data);
}

/** Active countries for the picker (cached in countries.js; [ZA] until the migration is live). */
export async function listActiveCountries() {
  return loadActiveCountries(async () => {
    const { data, error } = await supabase.rpc("list_active_countries");
    if (error) throw error;
    return data;
  });
}

/** Global-admin country list (all countries + counts); rejects for non-staff. */
export async function adminListCountries() {
  const data = await rpc("admin_list_countries", {}, "Couldn't load countries. Please try again.");
  if (!Array.isArray(data)) return [];
  return data
    .map((row) => ({
      iso2: String(row?.iso2 || "").toUpperCase(),
      name: String(row?.name || "").trim(),
      active: row?.active === true,
      dialCode: String(row?.dial_code || "").trim(),
      currencyCode: String(row?.currency_code || "").trim(),
      currencySymbol: String(row?.currency_symbol || "").trim(),
      defaultTimezone: String(row?.default_timezone || "").trim(),
      emergencyNumber: String(row?.emergency_number || "").trim(),
      subdivisionLabel: String(row?.subdivision_label || "").trim(),
      sortOrder: Number(row?.sort_order) || 100,
      cityCount: Number(row?.city_count) || 0,
      watchCount: Number(row?.watch_count) || 0,
    }))
    .filter((c) => c.iso2 && c.name);
}

/** Global-admin toggle; the RPC refuses to disable the last active country. */
export async function adminSetCountryActive(iso2, active) {
  return rpc(
    "admin_set_country_active",
    { p_iso2: String(iso2 || "").toUpperCase(), p_active: Boolean(active) },
    "Couldn't update that country. Please try again."
  );
}

/** Find-or-create a city under an active country (signed-in; Nominatim fallback). */
export async function registerOrFindCityForCountry({ countryIso2, name, subdivision = null, lat = null, lng = null }) {
  const data = await rpc(
    "register_or_find_city_for_country",
    {
      p_country_iso2: String(countryIso2 || "ZA").toUpperCase(),
      p_name: name,
      p_subdivision: subdivision || null,
      p_lat: Number.isFinite(Number(lat)) ? Number(lat) : null,
      p_lng: Number.isFinite(Number(lng)) ? Number(lng) : null,
    },
    "Couldn't add that city. Please try again."
  );
  return normalizeRegisteredCity(data);
}

/** One city by id (for a city chosen at sign-up). Cities are public reference data. */
export async function loadCity(cityId) {
  if (!cityId) return null;
  const { data, error } = await supabase
    .from("cities")
    .select("id, name, province, near_label, country_iso2, country")
    .eq("id", cityId)
    .maybeSingle();
  if (error || !data) return null;
  return { id: data.id, name: data.name, province: data.province || "", nearLabel: data.near_label || "", countryIso2: data.country_iso2 || "", country: data.country || "", formerly: "", alsoKnownAs: "" };
}

export async function listCityWatches(cityId) {
  if (!cityId) return [];
  const data = await rpc("list_city_watches", { p_city_id: cityId }, "Couldn't load the watches. Please try again.");
  return normalizeWatchList(data);
}

export async function suggestSuburbs(cityId, query) {
  if (!cityId || !shouldSearchPlaces(query)) return [];
  const data = await rpc("suggest_suburbs", { p_city_id: cityId, p_q: String(query).slice(0, 80) }, "Couldn't check suburbs. Please try again.");
  return normalizeSuburbSuggestions(data);
}

export async function joinWatch(organizationId) {
  return rpc("join_watch", { p_org_id: organizationId }, "Couldn't join the watch. Please try again.");
}

export async function requestSuburbOrWatch({ cityId, suburbName, confirmNotListed = false, startWatch = false, watchName = null }) {
  const data = await rpc(
    "request_suburb_or_watch",
    {
      p_city_id: cityId,
      p_suburb_name: suburbName,
      p_confirm_not_listed: Boolean(confirmNotListed),
      p_start_watch: Boolean(startWatch),
      p_watch_name: watchName || null,
    },
    "Couldn't send your request. Please try again."
  );
  if (data && Array.isArray(data.suggestions)) {
    return { ...data, suggestions: normalizeSuburbSuggestions(data.suggestions) };
  }
  if (data && Array.isArray(data.watches)) {
    return { ...data, watches: normalizeWatchList(data.watches.map((w) => ({ ...w, suburb: data.name }))) };
  }
  return data;
}

export async function mySuburbRequests() {
  try {
    return normalizeMySuburbRequests(await rpc("my_suburb_requests", {}, ""));
  } catch {
    return [];
  }
}

/** Profile / Choose area: your city, your watch (name + suburb), waits, and whether you can change watch. */
export async function myHomeArea() {
  return normalizeHomeArea(await rpc("my_home_area", {}, "Couldn't load your area. Please try again."));
}

export async function setMyHomeCity(cityId) {
  return rpc("set_my_home_city", { p_city_id: cityId }, "Couldn't save your city. Please try again.");
}

/** Move to another approved watch (or join one if you're not in a watch yet). */
export async function switchMyWatch(orgId) {
  return rpc("switch_my_watch", { p_org_id: orgId }, "Couldn't change your watch. Please try again.");
}

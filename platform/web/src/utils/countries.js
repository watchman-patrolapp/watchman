/**
 * International Places Layer: country reference data (active countries only
 * come from the `list_active_countries()` RPC; the ZA fallback below mirrors
 * the seeded ZA row so the app works before the migration is applied and
 * shows no country picker while ZA is the only active country).
 */

export const ZA_COUNTRY = {
  iso2: "ZA",
  name: "South Africa",
  active: true,
  dialCode: "+27",
  currencyCode: "ZAR",
  currencySymbol: "R",
  defaultTimezone: "Africa/Johannesburg",
  emergencyNumber: "10111",
  subdivisionLabel: "Province",
  sortOrder: 1,
};

export const FALLBACK_COUNTRY = ZA_COUNTRY;

const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());

export function normalizeCountryCode(value) {
  const code = str(value).toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : "ZA";
}

/** One RPC / table row -> the UI shape. Null when it has no usable iso2/name. */
export function normalizeCountry(row) {
  const iso2 = str(row?.iso2).toUpperCase();
  if (!/^[A-Z]{2}$/.test(iso2) || !str(row?.name)) return null;
  if (iso2 === "ZA") {
    return {
      ...ZA_COUNTRY,
      name: str(row.name),
      dialCode: str(row.dial_code) || ZA_COUNTRY.dialCode,
      currencyCode: str(row.currency_code) || ZA_COUNTRY.currencyCode,
      currencySymbol: str(row.currency_symbol) || ZA_COUNTRY.currencySymbol,
      defaultTimezone: str(row.default_timezone) || ZA_COUNTRY.defaultTimezone,
      emergencyNumber: str(row.emergency_number) || ZA_COUNTRY.emergencyNumber,
      subdivisionLabel: str(row.subdivision_label) || ZA_COUNTRY.subdivisionLabel,
      sortOrder: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : ZA_COUNTRY.sortOrder,
      cityCount: Number(row.city_count) || 0,
      watchCount: Number(row.watch_count) || 0,
    };
  }
  return {
    iso2,
    name: str(row?.name),
    active: row?.active !== false,
    dialCode: str(row?.dial_code),
    currencyCode: str(row?.currency_code),
    currencySymbol: str(row?.currency_symbol),
    defaultTimezone: str(row?.default_timezone),
    emergencyNumber: str(row?.emergency_number),
    subdivisionLabel: str(row?.subdivision_label) || "Region",
    sortOrder: Number.isFinite(Number(row?.sort_order)) ? Number(row.sort_order) : 100,
    cityCount: Number(row?.city_count) || 0,
    watchCount: Number(row?.watch_count) || 0,
  };
}

export function normalizeCountries(data) {
  if (!Array.isArray(data)) return [];
  return data.map(normalizeCountry).filter(Boolean);
}

/** Active countries sorted by sort_order then name; falls back to [ZA]. */
export function normalizeActiveCountries(data) {
  const rows = normalizeCountries(data)
    .filter((c) => c.active !== false)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  return rows.length ? rows : [ZA_COUNTRY];
}

export function countryByIso2(countries, iso2) {
  const code = normalizeCountryCode(iso2);
  const list = Array.isArray(countries) ? countries : [];
  return list.find((c) => c.iso2 === code) || (code === "ZA" ? ZA_COUNTRY : null);
}

/** Country metadata with ZA fallbacks, for a country object, iso2, or nothing. */
export function resolveCountryMeta(countryOrIso2, countries) {
  if (countryOrIso2 && typeof countryOrIso2 === "object" && countryOrIso2.iso2) {
    return { ...ZA_COUNTRY, ...normalizeCountry(countryOrIso2) };
  }
  return countryByIso2(countries, countryOrIso2) || ZA_COUNTRY;
}

export function subdivisionLabelFor(countryOrIso2, countries) {
  return resolveCountryMeta(countryOrIso2, countries).subdivisionLabel || "Province";
}

export function timezoneFor(countryOrIso2, countries) {
  return resolveCountryMeta(countryOrIso2, countries).defaultTimezone || ZA_COUNTRY.defaultTimezone;
}

export function emergencyNumberFor(countryOrIso2, countries) {
  return resolveCountryMeta(countryOrIso2, countries).emergencyNumber || ZA_COUNTRY.emergencyNumber;
}

export function dialCodeFor(countryOrIso2, countries) {
  return resolveCountryMeta(countryOrIso2, countries).dialCode || ZA_COUNTRY.dialCode;
}

/** Deterministic money formatting from country metadata: "R 1,234.50" / "$ 1,234.50". */
export function formatCurrency(amount, countryOrIso2, countries) {
  const meta = resolveCountryMeta(countryOrIso2, countries);
  const value = Number(amount);
  if (!Number.isFinite(value)) return "";
  const symbol = meta.currencySymbol || meta.currencyCode || "R";
  const [whole, cents] = Math.abs(value).toFixed(2).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${value < 0 ? "-" : ""}${symbol} ${grouped}.${cents}`;
}

/** The picker is shown only once more than one country is active (ZA friction rule). */
export function shouldShowCountryPicker(countries) {
  return (Array.isArray(countries) ? countries : []).length > 1;
}

/**
 * Picker state for CityPicker: which countries to offer, the selected one
 * (preferred -> ZA -> first active), and its subdivision label.
 */
export function countryPickerState(countries, preferredIso2) {
  const list = (Array.isArray(countries) && countries.length ? countries : [ZA_COUNTRY])
    .map((c) => (c?.iso2 ? { ...ZA_COUNTRY, ...c } : c))
    .filter((c) => c?.iso2);
  const preferred = preferredIso2 ? normalizeCountryCode(preferredIso2) : null;
  const selected =
    (preferred && list.find((c) => c.iso2 === preferred)) ||
    list.find((c) => c.iso2 === "ZA") ||
    list[0] ||
    ZA_COUNTRY;
  return {
    countries: list,
    showPicker: shouldShowCountryPicker(list),
    selectedIso2: selected.iso2,
    selected,
    countryName: selected.name,
    subdivisionLabel: selected.subdivisionLabel || "Province",
  };
}

// ---------------------------------------------------------------------------
// Cached loader for list_active_countries(). The RPC caller is injected so
// this module stays importable in plain Node tests (no Supabase client).
// ---------------------------------------------------------------------------
let cachedCountries = null;
let pendingLoad = null;

export function cachedActiveCountries() {
  return cachedCountries;
}

export function setCachedActiveCountries(countries) {
  cachedCountries = normalizeActiveCountries(countries);
  return cachedCountries;
}

export function clearCountriesCache() {
  cachedCountries = null;
  pendingLoad = null;
}

/**
 * @param {() => Promise<unknown>} [loadRpc] returns the raw RPC payload.
 *   Defaults to a dynamic import of the Supabase client + the RPC.
 */
export async function loadActiveCountries(loadRpc) {
  if (cachedCountries) return cachedCountries;
  if (pendingLoad) return pendingLoad;
  pendingLoad = (async () => {
    try {
      let data;
      if (typeof loadRpc === "function") {
        data = await loadRpc();
      } else {
        const { supabase } = await import("../supabase/client.js");
        const { data: rpcData, error } = await supabase.rpc("list_active_countries");
        if (error) throw error;
        data = rpcData;
      }
      cachedCountries = normalizeActiveCountries(data);
      return cachedCountries;
    } catch {
      cachedCountries = [ZA_COUNTRY];
      return cachedCountries;
    } finally {
      pendingLoad = null;
    }
  })();
  return pendingLoad;
}

export function countryOptionLabel(country) {
  if (!country?.iso2) return "";
  return country.dialCode ? `${country.name} (${country.dialCode})` : country.name;
}

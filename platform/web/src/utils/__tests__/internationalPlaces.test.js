import test from "node:test";
import assert from "node:assert/strict";
import {
  ZA_COUNTRY,
  clearCountriesCache,
  countryByIso2,
  countryPickerState,
  dialCodeFor,
  emergencyNumberFor,
  formatCurrency,
  loadActiveCountries,
  normalizeActiveCountries,
  normalizeCountry,
  shouldShowCountryPicker,
  subdivisionLabelFor,
  timezoneFor,
} from "../countries.js";
import {
  buildNominatimSearchUrl,
  normalizeNominatimCountryCode,
  searchNominatimCities,
} from "../nominatimLookup.js";
import { normalizeCityResults } from "../placesView.js";

const GB = {
  iso2: "GB",
  name: "United Kingdom",
  active: true,
  dial_code: "+44",
  currency_code: "GBP",
  currency_symbol: "£",
  default_timezone: "Europe/London",
  emergency_number: "999",
  subdivision_label: "County",
  sort_order: 20,
};

test("ZA row normalises to the exact SA metadata", () => {
  const za = normalizeCountry({ iso2: "za", name: "South Africa", active: true });
  assert.equal(za.iso2, "ZA");
  assert.equal(za.dialCode, "+27");
  assert.equal(za.currencyCode, "ZAR");
  assert.equal(za.currencySymbol, "R");
  assert.equal(za.defaultTimezone, "Africa/Johannesburg");
  assert.equal(za.emergencyNumber, "10111");
  assert.equal(za.subdivisionLabel, "Province");
});

test("active list falls back to [ZA] and drops inactive rows", () => {
  assert.deepEqual(normalizeActiveCountries(null), [ZA_COUNTRY]);
  assert.deepEqual(normalizeActiveCountries([]), [ZA_COUNTRY]);
  const rows = normalizeActiveCountries([
    { ...GB, active: false },
    { iso2: "ZA", name: "South Africa", active: true },
  ]);
  assert.deepEqual(rows.map((c) => c.iso2), ["ZA"]);
});

test("loadActiveCountries caches the RPC result and falls back to ZA on error", async () => {
  clearCountriesCache();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return [{ iso2: "ZA", name: "South Africa", active: true }, GB];
  };
  const first = await loadActiveCountries(loader);
  const second = await loadActiveCountries(loader);
  assert.equal(calls, 1);
  assert.equal(first, second);
  assert.deepEqual(first.map((c) => c.iso2), ["ZA", "GB"]);

  clearCountriesCache();
  const fallenBack = await loadActiveCountries(async () => {
    throw new Error("rpc not live yet");
  });
  assert.deepEqual(fallenBack, [ZA_COUNTRY]);
  clearCountriesCache();
});

test("currency and meta resolvers use country metadata with ZA fallbacks", () => {
  const countries = normalizeActiveCountries([{ iso2: "ZA", name: "South Africa", active: true }, GB]);
  assert.equal(formatCurrency(1234.5, "ZA", countries), "R 1,234.50");
  assert.equal(formatCurrency(1234.5, "GB", countries), "£ 1,234.50");
  assert.equal(formatCurrency("nope", "ZA", countries), "");
  assert.equal(subdivisionLabelFor("GB", countries), "County");
  assert.equal(subdivisionLabelFor("US", countries), "Province");
  assert.equal(timezoneFor("GB", countries), "Europe/London");
  assert.equal(timezoneFor(undefined, countries), "Africa/Johannesburg");
  assert.equal(emergencyNumberFor("GB", countries), "999");
  assert.equal(emergencyNumberFor("XX", countries), "10111");
  assert.equal(dialCodeFor("GB", countries), "+44");
  assert.equal(countryByIso2(countries, "gb").name, "United Kingdom");
});

test("CityPicker country state: single-country ZA hides the picker, multi-country shows it", () => {
  const zaOnly = countryPickerState([ZA_COUNTRY]);
  assert.equal(zaOnly.showPicker, false);
  assert.equal(zaOnly.selectedIso2, "ZA");
  assert.equal(zaOnly.subdivisionLabel, "Province");

  const countries = normalizeActiveCountries([{ iso2: "ZA", name: "South Africa", active: true }, GB]);
  assert.equal(shouldShowCountryPicker([ZA_COUNTRY]), false);
  assert.equal(shouldShowCountryPicker(countries), true);

  const gb = countryPickerState(countries, "GB");
  assert.equal(gb.showPicker, true);
  assert.equal(gb.selectedIso2, "GB");
  assert.equal(gb.subdivisionLabel, "County");

  // Unknown/not-yet-active preference falls back to ZA, never to a dead country.
  assert.equal(countryPickerState(countries, "US").selectedIso2, "ZA");
  assert.equal(countryPickerState(null, null).selectedIso2, "ZA");
  assert.equal(countryPickerState(null, null).showPicker, false);
});

test("city results carry country_iso2 for scoped display", () => {
  const rows = normalizeCityResults([
    { id: "1", name: "Windhoek", province: "Khomas", country_iso2: "na", country: "Namibia" },
  ]);
  assert.equal(rows[0].countryIso2, "NA");
  assert.equal(rows[0].country, "Namibia");
});

test("nominatim country scoping defaults to za and honours the chosen country", () => {
  assert.equal(normalizeNominatimCountryCode("GB"), "gb");
  assert.equal(normalizeNominatimCountryCode(undefined), "za");
  assert.equal(normalizeNominatimCountryCode("not-a-code"), "za");
  assert.match(buildNominatimSearchUrl("Gqeberha"), /countrycodes=za/);
  assert.match(buildNominatimSearchUrl("London", { countryCode: "GB" }), /countrycodes=gb/);
  assert.doesNotMatch(buildNominatimSearchUrl("London", { countryCode: "GB" }), /countrycodes=za/);
});

test("searchNominatimCities scopes the request and drops other-country hits", async () => {
  const seen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return {
      ok: true,
      json: async () => [
        {
          name: "Windhoek",
          lat: "-22.5609",
          lon: "17.0658",
          class: "place",
          type: "city",
          display_name: "Windhoek, Khomas, Namibia",
          address: { state: "Khomas", country_code: "na" },
        },
        {
          name: "Windhoek",
          lat: "1",
          lon: "2",
          class: "place",
          type: "city",
          display_name: "Somewhere else",
          address: { state: "Elsewhere", country_code: "gb" },
        },
      ],
    };
  };
  try {
    const hits = await searchNominatimCities("Windhoek", { countryCode: "NA" });
    assert.equal(seen.length, 1);
    assert.match(seen[0], /countrycodes=na/);
    assert.deepEqual(hits, [
      {
        name: "Windhoek",
        lat: -22.5609,
        lng: 17.0658,
        subdivision: "Khomas",
        countryCode: "na",
        label: "Windhoek, Khomas, Namibia",
      },
    ]);

    await searchNominatimCities("Gqeberha");
    assert.match(seen[1], /countrycodes=za/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

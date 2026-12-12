import { useEffect, useId, useMemo, useRef, useState } from "react";
import { FaMapMarkerAlt, FaTimes } from "react-icons/fa";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { countryPickerState } from "../../utils/countries";
import { searchNominatimCities } from "../../utils/nominatimLookup";
import { listActiveCountries, registerOrFindCityForCountry, searchCities } from "../../utils/places";
import { cityOptionLabel, cityOptionNote, PLACES_DEBOUNCE_MS, shouldSearchPlaces } from "../../utils/placesView";

/**
 * "Where do you live?" city / town search. Typing an old name shows the current one,
 * e.g. "Grahamstown" -> "Makhanda, Eastern Cape (formerly Grahamstown)".
 *
 * International Places Layer: when more than one country is active a Country
 * selector appears above the search (defaulting to the chosen city's country
 * or ZA) and scopes both DB search and the Nominatim fallback. With only ZA
 * active there is no selector at all, so existing SA users see no extra step.
 */
export default function CityPicker({
  id = "city-picker",
  label = "City or town",
  value,
  onChange,
  required = false,
  hint,
  countries: countriesProp,
  countryIso2,
  defaultCountryIso2,
  onCountryChange,
  allowNominatimFallback = true,
}) {
  const listId = useId();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState([]);
  const [nominatimResults, setNominatimResults] = useState([]);
  const [highlight, setHighlight] = useState(0);
  const [loading, setLoading] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [error, setError] = useState("");
  const [loadedCountries, setLoadedCountries] = useState(null);
  const query = useDebouncedValue(text, PLACES_DEBOUNCE_MS);
  const inputRef = useRef(null);

  useEffect(() => {
    if (countriesProp) return undefined;
    let ignore = false;
    void listActiveCountries().then((rows) => {
      if (!ignore) setLoadedCountries(rows);
    });
    return () => {
      ignore = true;
    };
  }, [countriesProp]);

  const picker = useMemo(
    () =>
      countryPickerState(
        countriesProp || loadedCountries,
        countryIso2 || value?.countryIso2 || defaultCountryIso2
      ),
    [countriesProp, loadedCountries, countryIso2, value?.countryIso2, defaultCountryIso2]
  );
  const { showPicker, selectedIso2, selected: selectedCountry, subdivisionLabel } = picker;

  const changeCountry = (iso2) => {
    onCountryChange?.(iso2);
    setText("");
    setResults([]);
    setNominatimResults([]);
    setOpen(false);
    // A city chosen under another country no longer matches the search scope.
    if (value?.id && value?.countryIso2 && value.countryIso2.toUpperCase() !== iso2.toUpperCase()) {
      onChange?.(null);
    }
  };

  useEffect(() => {
    setNominatimResults([]);
    if (!open || !shouldSearchPlaces(query)) {
      setResults([]);
      setLoading(false);
      return undefined;
    }
    let ignore = false;
    setLoading(true);
    setError("");
    searchCities(query, 8, selectedIso2)
      .then(async (rows) => {
        if (ignore) return;
        setResults(rows);
        setHighlight(0);
        if (!rows.length && allowNominatimFallback) {
          try {
            const hits = await searchNominatimCities(query, { countryCode: selectedIso2, limit: 5 });
            if (!ignore) setNominatimResults(hits);
          } catch {
            if (!ignore) setNominatimResults([]);
          }
        }
      })
      .catch((err) => {
        if (ignore) return;
        setResults([]);
        setError(err?.friendly || "Couldn't search cities. Please try again.");
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, [query, open, selectedIso2, allowNominatimFallback]);

  const choose = (city) => {
    onChange?.(city);
    setText("");
    setOpen(false);
    setResults([]);
    setNominatimResults([]);
  };

  const chooseNominatim = async (hit) => {
    if (registering) return;
    setRegistering(true);
    setError("");
    try {
      const city = await registerOrFindCityForCountry({
        countryIso2: selectedIso2,
        name: hit.name,
        subdivision: hit.subdivision || null,
        lat: hit.lat,
        lng: hit.lng,
      });
      choose(
        city || {
          id: "",
          name: hit.name,
          province: hit.subdivision || "",
          countryIso2: selectedIso2,
          country: selectedCountry?.name || "",
          formerly: "",
          alsoKnownAs: "",
        }
      );
    } catch {
      // Signed-out (/register) or not-yet-live RPC: keep the picked place as a
      // named value so it displays; it is registered once the user is signed in.
      choose({
        id: "",
        name: hit.name,
        province: hit.subdivision || "",
        countryIso2: selectedIso2,
        country: selectedCountry?.name || "",
        lat: hit.lat,
        lng: hit.lng,
        needsRegistration: true,
        formerly: "",
        alsoKnownAs: "",
      });
    } finally {
      setRegistering(false);
    }
  };

  const onKeyDown = (e) => {
    if (!results.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(results[highlight]);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  const countrySelector = showPicker ? (
    <div className="mb-3">
      <label htmlFor={`${id}-country`} className="mb-1 block text-sm font-medium text-text-primary">
        Country
      </label>
      <select
        id={`${id}-country`}
        className="input border w-full"
        value={selectedIso2}
        onChange={(e) => changeCountry(e.target.value)}
      >
        {picker.countries.map((c) => (
          <option key={c.iso2} value={c.iso2}>
            {c.name}
          </option>
        ))}
      </select>
    </div>
  ) : null;

  const hasValue = Boolean(value?.id || value?.name);
  if (hasValue) {
    const note = cityOptionNote(value);
    return (
      <div>
        {countrySelector}
        <p className="mb-1 block text-sm font-medium text-text-primary">
          {label}
          {required ? <span className="text-danger" aria-hidden> *</span> : null}
        </p>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2">
          <p className="flex items-center gap-2 text-sm text-gray-900 dark:text-white">
            <FaMapMarkerAlt className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" aria-hidden />
            <span>
              {cityOptionLabel(value)}
              {note ? <span className="text-text-tertiary"> {note}</span> : null}
              {showPicker && value.country ? <span className="text-text-tertiary"> · {value.country}</span> : null}
            </span>
          </p>
          <button
            type="button"
            onClick={() => {
              onChange?.(null);
              setOpen(true);
              setTimeout(() => inputRef.current?.focus(), 0);
            }}
            className="inline-flex items-center gap-1 text-sm font-medium text-teal-700 dark:text-teal-400 hover:underline"
          >
            <FaTimes className="h-3 w-3" aria-hidden />
            Change
          </button>
        </div>
        {hint ? <p className="mt-1 text-sm text-text-tertiary">{hint}</p> : null}
      </div>
    );
  }

  const showList = open && shouldSearchPlaces(text);
  const defaultHint = showPicker
    ? `Cities and towns in ${selectedCountry?.name || "the chosen country"}. Not listed? Pick a match from the map search below.${subdivisionLabel ? ` (${subdivisionLabel} is shown where known.)` : ""}`
    : "South Africa only. Old names work too, e.g. Port Elizabeth or Grahamstown.";
  return (
    <div className="relative">
      {countrySelector}
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-text-primary">
        {label}
        {required ? <span className="text-danger" aria-hidden> *</span> : null}
      </label>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && results[highlight] ? `${listId}-${highlight}` : undefined}
        autoComplete="off"
        placeholder="Start typing your city or town"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={onKeyDown}
        className="input border w-full"
      />
      {showList ? (
        <ul
          id={listId}
          role="listbox"
          className="absolute z-20 mt-1 max-h-72 w-full overflow-auto rounded-lg border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          {loading && !results.length && !nominatimResults.length ? (
            <li className="px-3 py-2 text-sm text-text-tertiary">Searching…</li>
          ) : error ? (
            <li className="px-3 py-2 text-sm text-danger">{error}</li>
          ) : !results.length && !nominatimResults.length ? (
            <li className="px-3 py-2 text-sm text-text-tertiary">
              {selectedIso2 === "ZA" && !showPicker
                ? "No South African city or town by that name. Check the spelling."
                : `No city or town by that name in ${selectedCountry?.name || "that country"}. Check the spelling.`}
            </li>
          ) : (
            <>
              {results.map((city, i) => {
                const note = cityOptionNote(city);
                return (
                  <li
                    key={city.id}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === highlight}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      choose(city);
                    }}
                    onMouseEnter={() => setHighlight(i)}
                    className={`cursor-pointer px-3 py-2 text-sm ${
                      i === highlight ? "bg-teal-50 dark:bg-teal-900/30" : ""
                    } text-gray-900 dark:text-white`}
                  >
                    {cityOptionLabel(city)}
                    {note ? <span className="text-text-tertiary"> {note}</span> : null}
                  </li>
                );
              })}
              {nominatimResults.length ? (
                <>
                  <li className="px-3 py-1 text-xs font-semibold uppercase tracking-wide text-text-tertiary">
                    {registering ? "Adding…" : "Not listed? From the map"}
                  </li>
                  {nominatimResults.map((hit) => (
                    <li
                      key={`${hit.name}-${hit.lat}-${hit.lng}`}
                      role="option"
                      aria-selected={false}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        void chooseNominatim(hit);
                      }}
                      className="cursor-pointer px-3 py-2 text-sm text-gray-900 hover:bg-teal-50 dark:text-white dark:hover:bg-teal-900/30"
                    >
                      {[hit.name, hit.subdivision].filter(Boolean).join(", ")}
                      <span className="text-text-tertiary"> · {selectedCountry?.name || selectedIso2}</span>
                    </li>
                  ))}
                </>
              ) : null}
            </>
          )}
        </ul>
      ) : null}
      <p className="mt-1 text-sm text-text-tertiary">{hint || defaultHint}</p>
    </div>
  );
}

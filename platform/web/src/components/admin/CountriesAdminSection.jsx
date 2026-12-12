import { useCallback, useEffect, useState } from "react";
import toast from "../../utils/notify";
import { adminListCountries, adminSetCountryActive } from "../../utils/places";

/**
 * Global-admin Countries panel (International Places Layer).
 * Visible only to global app staff (admin / technical_support) and platform
 * staff; the RPCs enforce the same rule server-side. Toggling a country on
 * makes the country picker appear in CityPicker flows; the last active
 * country cannot be switched off.
 */
export default function CountriesAdminSection() {
  const [countries, setCountries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyIso2, setBusyIso2] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setCountries(await adminListCountries());
    } catch (err) {
      setError(err?.friendly || "Couldn't load countries. Please try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeCount = countries.filter((c) => c.active).length;

  const toggle = async (country) => {
    const next = !country.active;
    if (!next && activeCount <= 1) {
      toast.error("Activate another country first — the last active country can't be switched off.");
      return;
    }
    setBusyIso2(country.iso2);
    try {
      await adminSetCountryActive(country.iso2, next);
      setCountries((prev) => prev.map((c) => (c.iso2 === country.iso2 ? { ...c, active: next } : c)));
      toast.success(`${country.name} ${next ? "activated" : "deactivated"}.`);
    } catch (err) {
      toast.error(err?.friendly || `Couldn't update ${country.name}. Please try again.`);
    } finally {
      setBusyIso2("");
    }
  };

  if (loading) return <p className="text-sm text-text-tertiary">Loading countries…</p>;
  if (error) {
    return (
      <div>
        <p className="text-sm text-danger">{error}</p>
        <button type="button" onClick={() => void load()} className="mt-2 text-sm font-medium text-teal-700 hover:underline dark:text-teal-400">
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-sm text-text-tertiary">
        Activating a country makes it selectable in the city picker. South Africa stays on unless another country is
        active — the last active country can&apos;t be switched off.
      </p>
      <ul className="divide-y divide-gray-100 dark:divide-gray-700">
        {countries.map((country) => (
          <li key={country.iso2} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
            <div>
              <p className="text-sm font-medium text-gray-900 dark:text-white">
                {country.name} <span className="text-text-tertiary">({country.iso2})</span>
              </p>
              <p className="text-xs text-text-tertiary">
                {country.dialCode || "—"} · {country.currencyCode || "—"} ({country.currencySymbol || "—"}) · Emergency{" "}
                {country.emergencyNumber || "—"}
              </p>
              <p className="text-xs text-text-tertiary">
                {country.watchCount} watch(es) · {country.cityCount} city(ies) · {country.defaultTimezone} ·{" "}
                {country.subdivisionLabel}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={country.active}
              aria-label={`${country.name} active`}
              disabled={Boolean(busyIso2) || (!country.active ? false : activeCount <= 1)}
              onClick={() => void toggle(country)}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition disabled:opacity-50 ${
                country.active ? "bg-teal-600" : "bg-gray-300 dark:bg-gray-600"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                  country.active ? "translate-x-5" : "translate-x-0.5"
                }`}
              />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

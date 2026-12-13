import { useEffect, useState } from "react";
import { FaTimes } from "react-icons/fa";
import { normalizeBillingCatalog } from "../../utils/organizationBilling";

/** Settings drawer: separate NW + Security fee bands, trial/grace/rate, issuer details. */
/** Ascending cutoffs; only the last band may be null (unlimited/"Large"). */
export function validateFeeBands(bands, label) {
  let prev = -1;
  for (let i = 0; i < bands.length; i++) {
    const max = bands[i].max_patrollers;
    if (max == null || max === "") {
      if (i !== bands.length - 1) return `${label}: only the last band may be unlimited (blank max patrollers).`;
      return null;
    }
    const n = Number(max);
    if (!Number.isFinite(n) || n < 0) return `${label}: max patrollers must be 0 or more.`;
    if (n <= prev) return `${label}: max patrollers must be in ascending order.`;
    prev = n;
  }
  return null;
}

export default function FeeBandsSettingsDrawer({ open, onClose, catalog, onSave, busy }) {
  const [form, setForm] = useState(() => normalizeBillingCatalog(catalog));
  const [error, setError] = useState("");

  useEffect(() => {
    if (open) setForm(normalizeBillingCatalog(catalog));
  }, [open, catalog]);

  if (!open) return null;

  const inputCls = "w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1.5 text-sm text-gray-900 dark:text-white";
  const labelCls = "text-xs font-medium text-gray-600 dark:text-gray-300";

  function setBand(kind, idx, field, value) {
    setForm((prev) => ({
      ...prev,
      [kind]: prev[kind].map((b, i) => (i === idx ? { ...b, [field]: field === "label" ? value : value } : b)),
    }));
  }
  function setIssuer(field, value) {
    setForm((prev) => ({ ...prev, issuer_details: { ...prev.issuer_details, [field]: value } }));
  }

  function bandEditor(title, kind, maxLabel) {
    const bandLabelCls = `${labelCls} flex flex-col justify-end gap-1`;
    return (
      <fieldset className="mt-4">
        <legend className="text-sm font-semibold text-gray-900 dark:text-white">{title}</legend>
        <div className="mt-2 space-y-2">
          {form[kind].map((b, i) => (
            <div key={i} className="grid grid-cols-2 items-end gap-x-2 gap-y-2 min-[640px]:grid-cols-[minmax(0,1fr)_minmax(10.5rem,1.5fr)_minmax(0,1fr)_minmax(0,1fr)]">
              <label className={bandLabelCls}>Band
                <input className={inputCls} value={b.label} onChange={(e) => setBand(kind, i, "label", e.target.value)} />
              </label>
              <label className={`${bandLabelCls} min-[640px]:whitespace-nowrap`}>{maxLabel}
                <input className={inputCls} type="number" min="0" value={b.max_patrollers ?? ""} onChange={(e) => setBand(kind, i, "max_patrollers", e.target.value === "" ? null : Number(e.target.value))} />
              </label>
              <label className={bandLabelCls}>ZAR / year
                <input className={inputCls} type="number" min="0" value={b.zar} onChange={(e) => setBand(kind, i, "zar", Number(e.target.value) || 0)} />
              </label>
              <label className={bandLabelCls}>USD / year
                <input className={inputCls} type="number" min="0" value={b.usd} onChange={(e) => setBand(kind, i, "usd", Number(e.target.value) || 0)} />
              </label>
            </div>
          ))}
        </div>
      </fieldset>
    );
  }

  async function submit(e) {
    e.preventDefault();
    const bandError =
      validateFeeBands(form.nw_fee_bands, "Neighbourhood Watch bands") ||
      validateFeeBands(form.security_fee_bands, "Security Company bands");
    if (bandError) {
      setError(bandError);
      return;
    }
    setError("");
    await onSave?.(normalizeBillingCatalog({
      ...form,
      trial_months: Number(form.trial_months) || 0,
      grace_days: Number(form.grace_days) || 0,
      usd_exchange_rate: Number(form.usd_exchange_rate) || 18,
      nw_fee_bands: form.nw_fee_bands.map((b) => ({ ...b, zar: Number(b.zar) || 0, usd: Number(b.usd) || 0, max_patrollers: b.max_patrollers == null || b.max_patrollers === "" ? null : Number(b.max_patrollers) })),
      security_fee_bands: form.security_fee_bands.map((b) => ({ ...b, zar: Number(b.zar) || 0, usd: Number(b.usd) || 0, max_patrollers: b.max_patrollers == null || b.max_patrollers === "" ? null : Number(b.max_patrollers) })),
      issuer_details: form.issuer_details,
    }));
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" role="dialog" aria-modal="true" aria-label="Billing settings">
      <form onSubmit={submit} className="h-full w-full max-w-3xl overflow-y-auto bg-white dark:bg-gray-800 p-6 shadow-xl">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Settings / Fee Bands</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">Neighbourhood Watch and Security Company bands are completely separate. Residents are always free.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close settings" className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-300">
            <FaTimes aria-hidden />
          </button>
        </div>

        {bandEditor("Neighbourhood Watch fee bands (patrollers)", "nw_fee_bands", "Max patrollers (blank = ∞)")}
        {bandEditor("Security Company fee bands (staff/operators)", "security_fee_bands", "Max staff (blank = ∞)")}

        <div className="mt-4 grid grid-cols-3 gap-3">
          <label className={labelCls}>Default trial months
            <input className={inputCls} type="number" min="0" value={form.trial_months} onChange={(e) => setForm((p) => ({ ...p, trial_months: e.target.value }))} />
          </label>
          <label className={labelCls}>Grace days
            <input className={inputCls} type="number" min="0" value={form.grace_days} onChange={(e) => setForm((p) => ({ ...p, grace_days: e.target.value }))} />
          </label>
          <label className={labelCls}>USD exchange rate (ZAR per $1)
            <input className={inputCls} type="number" min="0" step="0.0001" value={form.usd_exchange_rate} onChange={(e) => setForm((p) => ({ ...p, usd_exchange_rate: e.target.value }))} />
          </label>
        </div>

        <fieldset className="mt-5">
          <legend className="text-sm font-semibold text-gray-900 dark:text-white">Invoice issuer / banking / PayPal details</legend>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            {[
              ["issuer_name", "Issuer name"], ["email", "Billing email"],
              ["bank_name", "Bank name"], ["account_holder", "Account holder"],
              ["account_number", "Account number"], ["branch_code", "Branch code"],
              ["swift_code", "SWIFT code"], ["paypal_email", "PayPal email"],
            ].map(([field, label]) => (
              <label key={field} className={labelCls}>{label}
                <input className={inputCls} value={form.issuer_details[field] || ""} onChange={(e) => setIssuer(field, e.target.value)} />
              </label>
            ))}
            <label className={`${labelCls} sm:col-span-2`}>Footer note
              <input className={inputCls} value={form.issuer_details.footer_note || ""} onChange={(e) => setIssuer("footer_note", e.target.value)} />
            </label>
          </div>
        </fieldset>

        {error ? (
          <p role="alert" className="mt-4 rounded-lg bg-red-50 dark:bg-red-900/20 px-3 py-2 text-sm text-red-700 dark:text-red-200">{error}</p>
        ) : null}
        <div className="mt-6 flex gap-2">
          <button type="submit" disabled={busy} className="rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50">
            {busy ? "Saving…" : "Save settings"}
          </button>
          <button type="button" onClick={onClose} className="rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200">Cancel</button>
        </div>
      </form>
    </div>
  );
}

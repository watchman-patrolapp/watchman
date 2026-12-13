import { useEffect, useMemo, useState } from "react";
import { FaTimes } from "react-icons/fa";
import { convertUsdToZar, convertZarToUsd, formatMoney, normalizeBillingCatalog } from "../../utils/organizationBilling";

/**
 * Record payment modal. PayPal shows BOTH USD and ZAR inputs with live
 * conversion (editing either side updates the other) so both amounts are saved.
 */
export default function RecordPaymentModal({ open, onClose, org, fee, catalog, onSubmit, busy }) {
  const rates = useMemo(() => normalizeBillingCatalog(catalog), [catalog]);
  const [method, setMethod] = useState("eft");
  const [zar, setZar] = useState("");
  const [usd, setUsd] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [periodMonths, setPeriodMonths] = useState(12);
  const [usdManual, setUsdManual] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMethod("eft");
    setZar(fee ? String(fee.zar ?? "") : "");
    setUsd(fee ? String(fee.usd ?? "") : "");
    setInvoiceNumber("");
    setNotes("");
    setPeriodMonths(12);
    setUsdManual(false);
  }, [open, org?.id, fee?.zar, fee?.usd]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open || !org) return null;

  // Once the user types a USD amount themselves (e.g. 139.99), editing ZAR
  // must not overwrite/round it — preserve their exact decimal USD input.
  function onZar(v) {
    setZar(v);
    if (!usdManual && v !== "" && Number.isFinite(Number(v))) {
      setUsd((Number(v) / rates.usd_exchange_rate).toFixed(2));
    }
  }
  function onUsd(v) {
    setUsdManual(true);
    setUsd(v);
    if (v !== "" && Number.isFinite(Number(v))) setZar(String(convertUsdToZar(Number(v), rates)));
  }

  async function submit(e) {
    e.preventDefault();
    await onSubmit?.({
      payment_method: method,
      currency: method === "paypal" ? "USD" : (fee?.currency === "USD" ? "USD" : "ZAR"),
      amount_zar: zar === "" ? null : Number(zar),
      amount_usd: usd === "" ? null : Number(usd),
      invoice_number: invoiceNumber || null,
      notes: notes || null,
      period_months: Number(periodMonths) || 12,
    });
  }

  const inputCls = "mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-white";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Record payment">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Record payment</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">{org.name} · suggested {fee ? formatMoney(fee.amount, fee.currency) : "—"}/year</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-300">
            <FaTimes aria-hidden />
          </button>
        </div>

        <label className="mt-4 block text-xs font-medium text-gray-600 dark:text-gray-300">Method
          <select className={inputCls} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="eft">EFT</option>
            <option value="cash">Cash</option>
            <option value="paypal">PayPal</option>
          </select>
        </label>

        {method === "paypal" ? (
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">Amount USD ($)
              <input className={inputCls} type="number" min="0" step="0.01" value={usd} onChange={(e) => onUsd(e.target.value)} placeholder="140" />
            </label>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">Amount ZAR (R)
              <input className={inputCls} type="number" min="0" step="1" value={zar} onChange={(e) => onZar(e.target.value)} placeholder="2520" />
            </label>
            <p className="col-span-2 text-xs text-gray-500 dark:text-gray-400">
              Both USD and ZAR are saved. Rate: 1 USD = R {rates.usd_exchange_rate}.
            </p>
          </div>
        ) : (
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">Amount ZAR (R)
              <input className={inputCls} type="number" min="0" step="1" value={zar} onChange={(e) => onZar(e.target.value)} />
            </label>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">Amount USD ($) — optional
              <input className={inputCls} type="number" min="0" step="0.01" value={usd} onChange={(e) => onUsd(e.target.value)} />
            </label>
          </div>
        )}

        <label className="mt-3 block text-xs font-medium text-gray-600 dark:text-gray-300">Invoice number (optional)
          <input className={inputCls} value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="WM-2026-001" />
        </label>
        <label className="mt-3 block text-xs font-medium text-gray-600 dark:text-gray-300">Period (months)
          <input className={inputCls} type="number" min="1" value={periodMonths} onChange={(e) => setPeriodMonths(e.target.value)} />
        </label>
        <label className="mt-3 block text-xs font-medium text-gray-600 dark:text-gray-300">Notes
          <textarea className={inputCls} rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>

        <div className="mt-5 flex gap-2">
          <button type="submit" disabled={busy} className="flex-1 rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50">
            {busy ? "Saving…" : "Record payment"}
          </button>
          <button type="button" onClick={onClose} className="rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200">Cancel</button>
        </div>
      </form>
    </div>
  );
}

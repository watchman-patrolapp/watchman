import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { FaPrint, FaTimes } from "react-icons/fa";
import {
  convertUsdToZar,
  convertZarToUsd,
  formatMoney,
  invoiceNumberFor,
  normalizeBillingCatalog,
} from "../../utils/organizationBilling";

const PRINT_CSS = `
@media print {
  body > *:not(.wm-invoice-portal) { display: none !important; }
  .wm-invoice-portal .wm-invoice-overlay { position: static !important; inset: auto !important; overflow: visible !important; background: none !important; padding: 0 !important; display: block !important; }
  .wm-invoice-portal .wm-invoice-sheet { box-shadow: none !important; border: none !important; margin: 0 !important; max-width: none !important; width: 100% !important; }
  .wm-invoice-no-print { display: none !important; }
  @page { size: A4 portrait; margin: 12mm; }
}`;

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString("en-ZA", { year: "numeric", month: "short", day: "numeric" });
}
function localDateStr(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function addDays(date, days) {
  const d = date instanceof Date ? new Date(date) : new Date();
  d.setDate(d.getDate() + days);
  return localDateStr(d);
}

/**
 * Built-in invoice / paid-receipt generator. Print sets document.title to
 * "Invoice <number> — <org>" (or Receipt…), prints one clean A4 page with no
 * app chrome, restores the title, and logs via onPrintLog (dashboard RPC).
 */
export default function InvoiceGeneratorModal({ open, onClose, org, fee, catalog, onPrintLog }) {
  const rates = useMemo(() => normalizeBillingCatalog(catalog), [catalog]);
  const issuer = rates.issuer_details;
  const [mode, setMode] = useState("invoice"); // invoice | receipt
  const [number, setNumber] = useState("");
  const [description, setDescription] = useState("");
  const [issueDate, setIssueDate] = useState(() => localDateStr());
  const [dueDate, setDueDate] = useState(() => addDays(new Date(), 14));
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("ZAR");
  const [printing, setPrinting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode("invoice");
    setNumber(invoiceNumberFor(new Date()));
    setCurrency(fee?.currency === "USD" ? "USD" : "ZAR");
    setAmount(fee ? String(fee.amount ?? (fee.currency === "USD" ? fee.usd : fee.zar) ?? "") : "");
    setDescription(
      `Watchman annual subscription — ${fee?.bandLabel ? `${fee.bandLabel} band, ` : ""}12 months (patrollers/staff billed; residents always free)`
    );
    setIssueDate(localDateStr());
    setDueDate(addDays(new Date(), 14));
  }, [open, org?.id, fee?.amount, fee?.currency]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open || !org) return null;

  const amt = Number(amount) || 0;
  const zarAmount = currency === "USD" ? convertUsdToZar(amt, rates) : amt;
  const usdAmount = currency === "USD" ? amt : convertZarToUsd(amt, rates);
  const isReceipt = mode === "receipt";
  const titleWord = isReceipt ? "Receipt" : "Invoice";

  async function handlePrint() {
    if (printing) return;
    setPrinting(true);
    const previousTitle = document.title;
    document.title = `${titleWord} ${number} — ${org.name}`;
    try {
      await onPrintLog?.({
        invoice_number: number,
        currency,
        amount_zar: Math.round(zarAmount),
        amount_usd: Math.round(usdAmount * 100) / 100,
        mode,
        description,
        issue_date: issueDate,
        due_date: dueDate,
      });
    } catch {
      // Logging must never block printing.
    }
    try {
      window.print();
    } finally {
      document.title = previousTitle;
      setPrinting(false);
    }
  }

  const inputCls = "w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white";

  return createPortal(
    <div className="wm-invoice-portal">
    <div className="wm-invoice-overlay fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={isReceipt ? "Payment receipt" : "Invoice"}>
      <style>{PRINT_CSS}</style>
      <div className="w-full max-w-3xl space-y-3">
        <div className="wm-invoice-no-print flex flex-wrap items-center gap-2 rounded-xl bg-white dark:bg-gray-800 p-3 shadow">
          <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden" role="tablist" aria-label="Invoice mode">
            <button type="button" role="tab" aria-selected={!isReceipt} onClick={() => setMode("invoice")}
              className={`px-3 py-1.5 text-sm font-medium ${!isReceipt ? "bg-teal-700 text-white" : "text-gray-700 dark:text-gray-200"}`}>
              Invoice (Unpaid)
            </button>
            <button type="button" role="tab" aria-selected={isReceipt} onClick={() => setMode("receipt")}
              className={`px-3 py-1.5 text-sm font-medium ${isReceipt ? "bg-teal-700 text-white" : "text-gray-700 dark:text-gray-200"}`}>
              Payment Receipt (Paid)
            </button>
          </div>
          <button type="button" onClick={() => void handlePrint()} disabled={printing}
            className="ml-auto inline-flex items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50">
            <FaPrint aria-hidden /> {printing ? "Printing…" : "Print / Save PDF"}
          </button>
          <button type="button" onClick={onClose} aria-label="Close invoice generator"
            className="rounded-lg border border-gray-300 dark:border-gray-600 p-2 text-gray-600 dark:text-gray-300">
            <FaTimes aria-hidden />
          </button>
        </div>

        <div className="wm-invoice-no-print grid gap-3 rounded-xl bg-white dark:bg-gray-800 p-4 shadow sm:grid-cols-4">
          <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Invoice number
            <input className={inputCls} value={number} onChange={(e) => setNumber(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Currency
            <select className={inputCls} value={currency} onChange={(e) => setCurrency(e.target.value)}>
              <option value="ZAR">ZAR (R)</option>
              <option value="USD">USD ($)</option>
            </select>
          </label>
          <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Amount ({currency})
            <input className={inputCls} type="number" min="0" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Description
            <input className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Issue date
            <input className={inputCls} type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Due date
            <input className={inputCls} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </label>
        </div>

        <div id="wm-invoice-sheet" className="wm-invoice-sheet rounded-xl bg-white p-6 text-gray-900 shadow sm:p-8">
          <div className="flex items-start justify-between gap-4 border-b-2 border-teal-700 pb-4">
            <div>
              <p className="text-xl font-bold text-teal-800">WATCHMAN</p>
              <p className="text-sm text-gray-600">{issuer.issuer_name}</p>
              {issuer.email ? <p className="text-sm text-gray-600">{issuer.email}</p> : null}
            </div>
            <div className="text-right">
              <p className="text-2xl font-bold uppercase">{titleWord}</p>
              <p className="text-sm text-gray-600">No: {number || "—"}</p>
              {isReceipt ? <p className="mt-1 inline-block rounded bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800">PAID</p> : null}
            </div>
          </div>

          <div className="mt-5 grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Billed to</p>
              <p className="font-semibold">{org.name}</p>
              <p className="text-gray-600">Patrollers/staff billed: {org._patrollerCount ?? "—"}</p>
              <p className="text-gray-600">Residents: always free ({org._residentCount ?? 0})</p>
            </div>
            <div className="sm:text-right">
              <p><span className="text-gray-500">Issue date:</span> {fmtDate(issueDate)}</p>
              {!isReceipt ? <p><span className="text-gray-500">Due date:</span> {fmtDate(dueDate)}</p> : null}
              <p><span className="text-gray-500">Billing period:</span> 12 months</p>
            </div>
          </div>

          <table className="mt-6 w-full text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="py-2 font-medium">Description</th>
                <th className="py-2 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b">
                <td className="py-3">{description || "Watchman annual subscription — 12 months"}</td>
                <td className="py-3 text-right font-semibold">{formatMoney(amt, currency)}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td className="py-3 text-right font-medium">{isReceipt ? "Amount Paid" : "Total due"} ({currency})</td>
                <td className="py-3 text-right text-base font-bold">{formatMoney(amt, currency)}</td>
              </tr>
            </tfoot>
          </table>
          <p className="text-xs text-gray-500">
            For reference: {formatMoney(zarAmount, "ZAR")} / {formatMoney(usdAmount, "USD")} (rate R/USD {rates.usd_exchange_rate}).
            {currency === "USD" || org._paymentMethod === "paypal" ? " PayPal payments are recorded in both USD and ZAR." : ""}
          </p>

          <div className="mt-6 rounded-lg p-4 text-white" style={{ backgroundColor: "#0f766e" }}>
            <p className="font-semibold">Payment details</p>
            {issuer.bank_name || issuer.account_number ? (
              <div className="mt-1 grid gap-x-6 gap-y-0.5 text-sm sm:grid-cols-2">
                {issuer.bank_name ? <p>Bank: {issuer.bank_name}</p> : null}
                {issuer.account_holder ? <p>Account holder: {issuer.account_holder}</p> : null}
                {issuer.account_number ? <p>Account number: {issuer.account_number}</p> : null}
                {issuer.branch_code ? <p>Branch code: {issuer.branch_code}</p> : null}
                {issuer.swift_code ? <p>SWIFT: {issuer.swift_code}</p> : null}
              </div>
            ) : (
              <p className="mt-1 text-sm">EFT details available from {issuer.email || "Watchman support"} — please quote invoice {number}.</p>
            )}
            {issuer.paypal_email ? <p className="mt-1 text-sm">PayPal: {issuer.paypal_email} (quote invoice {number})</p> : null}
            <p className="mt-1 text-sm">Please use invoice number {number} as your payment reference.</p>
          </div>

          <p className="mt-6 text-center text-xs text-gray-500">{issuer.footer_note}</p>
        </div>
      </div>
    </div>
    </div>,
    document.body
  );
}

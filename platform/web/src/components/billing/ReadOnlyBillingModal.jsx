import { Capacitor } from "@capacitor/core";
import { FaCheck, FaPauseCircle, FaTimes } from "react-icons/fa";

/**
 * Calm explanation of what stays available vs what pauses when an org is
 * read-only. No prices, no payment buttons, no external links — on native
 * Android this keeps the app 100% Google Play compliant, and SOS/emergency
 * flows are never gated.
 */
export default function ReadOnlyBillingModal({ open, onClose, orgName }) {
  if (!open) return null;
  const isNative = Capacitor.isNativePlatform();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Subscription status">
      <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            {orgName ? `${orgName} subscription` : "Subscription status"}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close"
            className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-300">
            <FaTimes aria-hidden />
          </button>
        </div>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          This is a renewal notice: your organisation&apos;s subscription is due for renewal, and admin tools may be paused until it is renewed. Nothing about personal safety changes — residents and SOS always remain 100% free and active.
        </p>

        <div className="mt-4 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-emerald-900 dark:text-emerald-200">
            <FaCheck aria-hidden /> Always active &amp; free
          </h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-emerald-900/90 dark:text-emerald-100/90">
            <li>Hold-to-SOS and Android Auto SOS</li>
            <li>All resident alerts and the emergency directory</li>
            <li>Viewing patrol history and chat</li>
          </ul>
        </div>

        <div className="mt-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-amber-900 dark:text-amber-200">
            <FaPauseCircle aria-hidden /> Due for renewal
          </h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-900/90 dark:text-amber-100/90">
            <li>New area broadcasts (may be paused until renewed)</li>
            <li>Equipment edits (may be paused until renewed)</li>
            <li>Analytics exports (may be paused until renewed)</li>
            <li>New invites (may be paused until renewed)</li>
          </ul>
        </div>

        {isNative ? (
          <p className="mt-4 text-sm text-gray-600 dark:text-gray-300">Please contact Watchman support to renew.</p>
        ) : (
          <p className="mt-4 text-sm text-gray-600 dark:text-gray-300">
            Please contact Watchman support for renewal by EFT, cash or PayPal.
          </p>
        )}
        <button type="button" onClick={onClose}
          className="mt-4 w-full rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800">
          Close
        </button>
      </div>
    </div>
  );
}

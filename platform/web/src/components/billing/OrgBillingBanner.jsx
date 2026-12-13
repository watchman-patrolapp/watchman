import { useState } from "react";
import { Capacitor } from "@capacitor/core";
import { FaInfoCircle } from "react-icons/fa";
import ReadOnlyBillingModal from "./ReadOnlyBillingModal";

/**
 * Org-admin billing banner. Renders ONLY when entitlement.show_banner is true
 * (the RPC sets that for org admins on grace/read-only/trial-ending orgs, and
 * always false for residents and regular patrollers).
 * Native Android: calm status text only — never prices, payment buttons or
 * external payment links (Google Play compliant).
 */
export default function OrgBillingBanner({ entitlement, orgName }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  if (!entitlement || entitlement.show_banner !== true) return null;

  const isNative = Capacitor.isNativePlatform();
  const state = entitlement.billing_state || entitlement.billingState;
  const days = entitlement.days_remaining ?? entitlement.daysRemaining;
  const message =
    state === "grace"
      ? `Your subscription is in its grace period${days != null ? ` — ${days} day${days === 1 ? "" : "s"} left` : ""} and is due for renewal soon, so admin tools may be paused if it lapses. Residents and SOS always remain 100% free and active.`
      : state === "expired_readonly"
        ? "Your subscription needs renewal — admin tools are due for renewal and may be paused until then. Residents and SOS always remain 100% free and active."
        : `Your free trial ends soon${days != null ? ` — ${days} day${days === 1 ? "" : "s"} left` : ""} and is due for renewal then, so admin tools may be paused if it lapses. Residents and SOS always remain 100% free and active.`;

  return (
    <>
      <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-800 dark:bg-amber-900/20">
        <FaInfoCircle className="shrink-0 text-amber-600 dark:text-amber-300" aria-hidden />
        <p className="min-w-0 flex-1 text-sm text-amber-900 dark:text-amber-100">{message}</p>
        {isNative ? (
          <span className="text-sm text-amber-800 dark:text-amber-200">Contact Watchman support</span>
        ) : (
          <button type="button" onClick={() => setDetailsOpen(true)}
            className="rounded-lg bg-teal-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-teal-800">
            View renewal details
          </button>
        )}
      </div>
      {!isNative ? (
        <ReadOnlyBillingModal open={detailsOpen} onClose={() => setDetailsOpen(false)} orgName={orgName} />
      ) : null}
    </>
  );
}

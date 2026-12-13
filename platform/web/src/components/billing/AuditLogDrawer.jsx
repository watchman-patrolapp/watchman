import { FaTimes } from "react-icons/fa";
import { formatWatchDate } from "../../utils/watchTime";

/** Recent billing_audit_log entries (platform/global staff only, via RLS). */
export default function AuditLogDrawer({ open, onClose, entries = [], loading }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" role="dialog" aria-modal="true" aria-label="Billing audit log">
      <div className="h-full w-full max-w-xl overflow-y-auto bg-white dark:bg-gray-800 p-6 shadow-xl">
        <div className="flex items-start justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Audit Log</h2>
          <button type="button" onClick={onClose} aria-label="Close audit log" className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 dark:text-gray-300">
            <FaTimes aria-hidden />
          </button>
        </div>
        {loading ? (
          <p className="mt-4 text-sm text-gray-500 dark:text-gray-400">Loading…</p>
        ) : entries.length === 0 ? (
          <p className="mt-4 text-sm text-gray-500 dark:text-gray-400">No billing audit entries yet. (The audit table appears after the trial/subscription migration is applied.)</p>
        ) : (
          <ul className="mt-4 space-y-2">
            {entries.map((e) => (
              <li key={e.id} className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                <p className="text-sm font-medium capitalize text-gray-900 dark:text-white">{String(e.action || "").replaceAll("_", " ")}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {formatWatchDate(e.created_at) || "—"}{e.organization_name ? ` · ${e.organization_name}` : ""}
                </p>
                {e.details && Object.keys(e.details).length ? (
                  <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-gray-50 dark:bg-gray-900 p-2 text-[11px] text-gray-600 dark:text-gray-300">{JSON.stringify(e.details, null, 2)}</pre>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

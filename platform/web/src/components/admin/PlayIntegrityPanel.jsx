import { useCallback, useEffect, useRef, useState } from "react";
import { FaSyncAlt } from "react-icons/fa";
import { supabase } from "../../supabase/client";
import BrandedLoader from "../layout/BrandedLoader";
import { friendlyError } from "../../utils/friendlyError";
import {
  PLAY_INTEGRITY_DISPLAY_LIMIT,
  PLAY_INTEGRITY_FETCH_LIMIT,
  PLAY_INTEGRITY_STATUS_FILTERS,
  PLAY_INTEGRITY_WINDOW_DAYS,
  appVersionLabel,
  deviceVerdictsLabel,
  filterPlayIntegrityChecks,
  formatPlayIntegrityTimestamp,
  playIntegrityWindowStart,
  summarizePlayIntegrityChecks,
  truncateUserId,
} from "../../utils/playIntegrityPanel";

/**
 * "Play Integrity Verdicts" panel (public.play_integrity_checks).
 * Rendered ONLY for global app staff / platform staff on /admin/play-integrity;
 * RLS re-checks the same rule server-side (is_global_app_staff() OR
 * is_platform_staff()) — staff SELECT only, Edge Function writes rows.
 * Read-only inspection while PLAY_INTEGRITY_MODE=log_only: use the recent
 * window to confirm Alpha testers pass cleanly before flipping to enforce.
 */

const SELECT_COLUMNS =
  "id,user_id,action,mode,passed,reason,app_verdict,device_verdicts,account_verdict,package_name,created_at";

const selectClass =
  "rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white";

function PassedBadge({ passed }) {
  return passed ? (
    <span className="inline-flex rounded-full bg-green-100 dark:bg-green-900/40 px-2 py-0.5 text-xs font-medium text-green-800 dark:text-green-300">
      Passed
    </span>
  ) : (
    <span className="inline-flex rounded-full bg-red-100 dark:bg-red-900/40 px-2 py-0.5 text-xs font-medium text-red-800 dark:text-red-300">
      Failed
    </span>
  );
}

function ModeBadge({ mode }) {
  const enforce = mode === "enforce";
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
        enforce
          ? "bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300"
          : "bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200"
      }`}
    >
      {mode || "—"}
    </span>
  );
}

function ReadinessBadge({ summary }) {
  if (summary.readiness === "clean") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-green-100 dark:bg-green-900/40 px-3 py-1 text-xs font-semibold text-green-800 dark:text-green-300" role="status">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-green-500" />
        Clean — no failures in the last {PLAY_INTEGRITY_WINDOW_DAYS} days
      </span>
    );
  }
  if (summary.readiness === "issues") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-red-100 dark:bg-red-900/40 px-3 py-1 text-xs font-semibold text-red-800 dark:text-red-300" role="status">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-red-500" />
        {summary.failed} failure{summary.failed === 1 ? "" : "s"} — review before enforcing
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-gray-100 dark:bg-gray-700 px-3 py-1 text-xs font-semibold text-gray-700 dark:text-gray-200" role="status">
      <span aria-hidden="true" className="h-2 w-2 rounded-full bg-gray-400" />
      No checks in the last {PLAY_INTEGRITY_WINDOW_DAYS} days yet
    </span>
  );
}

function SummaryTile({ label, value, sub }) {
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-4 py-3">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</p>
      <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-white">{value}</p>
      {sub ? <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{sub}</p> : null}
    </div>
  );
}

function VerdictCell({ children }) {
  return <span className="font-mono text-[11px] leading-snug break-words text-gray-700 dark:text-gray-300">{children}</span>;
}

export default function PlayIntegrityPanel() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState("all");
  const loadGen = useRef(0);

  const load = useCallback(async () => {
    const gen = ++loadGen.current;
    setLoading(true);
    setError(null);
    try {
      const { data, error: queryError } = await supabase
        .from("play_integrity_checks")
        .select(SELECT_COLUMNS)
        .gte("created_at", playIntegrityWindowStart())
        .order("created_at", { ascending: false })
        .limit(PLAY_INTEGRITY_FETCH_LIMIT);
      if (queryError) throw queryError;
      if (gen !== loadGen.current) return;
      setRows(data || []);
    } catch (err) {
      if (gen !== loadGen.current) return;
      setError(friendlyError(err, "Could not load Play Integrity checks."));
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      loadGen.current += 1;
    };
  }, [load]);

  const summary = summarizePlayIntegrityChecks(rows);
  const visible = filterPlayIntegrityChecks(rows, status).slice(0, PLAY_INTEGRITY_DISPLAY_LIMIT);

  return (
    <div>
      <p className="mb-4 text-sm text-text-tertiary">
        Recent Google Play Integrity verdicts from the Android app (currently{" "}
        <code className="font-mono text-xs">log_only</code> — checks are logged, never blocking). Use this window to
        confirm Alpha testers pass cleanly before flipping to enforce.
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <ReadinessBadge summary={summary} />
        <span className="text-xs text-gray-500 dark:text-gray-400">
          Last {PLAY_INTEGRITY_WINDOW_DAYS} days · {summary.total} check{summary.total === 1 ? "" : "s"} loaded
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Play Integrity summary">
        <SummaryTile label="Total checks" value={summary.total} sub={`last ${PLAY_INTEGRITY_WINDOW_DAYS} days`} />
        <SummaryTile
          label="Passed"
          value={summary.passed}
          sub={summary.passRate == null ? "no checks yet" : `${summary.passRate}% pass rate`}
        />
        <SummaryTile label="Failed" value={summary.failed} sub={summary.failed ? "review reasons below" : "none"} />
        <SummaryTile
          label="By mode"
          value={`${summary.byMode.log_only} / ${summary.byMode.enforce}`}
          sub="log_only / enforce"
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor="play-integrity-status-filter">
          Filter by status
        </label>
        <select
          id="play-integrity-status-filter"
          className={selectClass}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {PLAY_INTEGRITY_STATUS_FILTERS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-xl bg-teal-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-teal-700 disabled:opacity-50"
        >
          <FaSyncAlt className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          Refresh
        </button>
        <span className="text-xs text-gray-500 dark:text-gray-400">
          Showing {visible.length} of {filterPlayIntegrityChecks(rows, status).length} matching (latest{" "}
          {PLAY_INTEGRITY_DISPLAY_LIMIT})
        </span>
      </div>

      {loading ? (
        <div className="flex justify-center py-8">
          <BrandedLoader message="Loading Play Integrity checks…" size="sm" />
        </div>
      ) : error ? (
        <div className="mt-4 rounded-xl bg-red-50 dark:bg-red-900/30 px-4 py-3 text-sm text-red-900 dark:text-red-100" role="alert">
          <p>{error}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-2 font-medium text-teal-700 dark:text-teal-300 hover:underline"
          >
            Retry
          </button>
        </div>
      ) : visible.length === 0 ? (
        <p className="py-8 text-center text-sm text-gray-500 dark:text-gray-400" role="status">
          No Play Integrity checks match this filter in the last {PLAY_INTEGRITY_WINDOW_DAYS} days.
        </p>
      ) : (
        <>
          {/* Desktop table */}
          <div className="mt-4 hidden overflow-x-auto md:block">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-700 text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  <th scope="col" className="py-2 pr-3 font-medium">Time</th>
                  <th scope="col" className="py-2 pr-3 font-medium">User</th>
                  <th scope="col" className="py-2 pr-3 font-medium">App / version</th>
                  <th scope="col" className="py-2 pr-3 font-medium">App verdict</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Device verdict</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Mode</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Result</th>
                  <th scope="col" className="py-2 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.id} className="border-b border-gray-100 dark:border-gray-700/60 align-top">
                    <td className="whitespace-nowrap py-2.5 pr-3 text-gray-700 dark:text-gray-300">
                      {formatPlayIntegrityTimestamp(row.created_at)}
                      {row.action ? (
                        <span className="block text-xs text-gray-400 dark:text-gray-500">{row.action}</span>
                      ) : null}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-gray-700 dark:text-gray-300" title={row.user_id || undefined}>
                      {truncateUserId(row.user_id)}
                    </td>
                    <td className="py-2.5 pr-3 text-xs text-gray-700 dark:text-gray-300">{appVersionLabel(row)}</td>
                    <td className="py-2.5 pr-3">
                      <VerdictCell>{row.app_verdict || "—"}</VerdictCell>
                    </td>
                    <td className="py-2.5 pr-3">
                      <VerdictCell>{deviceVerdictsLabel(row)}</VerdictCell>
                    </td>
                    <td className="py-2.5 pr-3">
                      <ModeBadge mode={row.mode} />
                    </td>
                    <td className="py-2.5 pr-3">
                      <PassedBadge passed={row.passed === true} />
                    </td>
                    <td className="py-2.5 font-mono text-[11px] break-words text-gray-700 dark:text-gray-300">
                      {row.reason || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <ul className="mt-4 space-y-3 md:hidden">
            {visible.map((row) => (
              <li
                key={row.id}
                className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-4 py-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-gray-900 dark:text-white">
                      {formatPlayIntegrityTimestamp(row.created_at)}
                    </p>
                    <p className="mt-0.5 font-mono text-xs text-gray-500 dark:text-gray-400" title={row.user_id || undefined}>
                      {truncateUserId(row.user_id)}
                      {row.action ? ` · ${row.action}` : ""}
                    </p>
                  </div>
                  <PassedBadge passed={row.passed === true} />
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                  <div>
                    <dt className="text-gray-500 dark:text-gray-400">App / version</dt>
                    <dd className="mt-0.5 text-gray-800 dark:text-gray-200">{appVersionLabel(row)}</dd>
                  </div>
                  <div>
                    <dt className="text-gray-500 dark:text-gray-400">Mode</dt>
                    <dd className="mt-0.5">
                      <ModeBadge mode={row.mode} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-500 dark:text-gray-400">App verdict</dt>
                    <dd className="mt-0.5">
                      <VerdictCell>{row.app_verdict || "—"}</VerdictCell>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-500 dark:text-gray-400">Device verdict</dt>
                    <dd className="mt-0.5">
                      <VerdictCell>{deviceVerdictsLabel(row)}</VerdictCell>
                    </dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-gray-500 dark:text-gray-400">Reason</dt>
                    <dd className="mt-0.5 font-mono text-[11px] break-words text-gray-800 dark:text-gray-200">
                      {row.reason || "—"}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

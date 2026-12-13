/**
 * Pure helpers for the Global Admin Play Integrity panel.
 * Rows come from public.play_integrity_checks (see migration
 * 20261212190000_play_integrity_checks.sql). The table does not log an app
 * version/versionCode today, so versionLabel falls back gracefully.
 */

export const PLAY_INTEGRITY_WINDOW_DAYS = 7;
export const PLAY_INTEGRITY_FETCH_LIMIT = 500;
export const PLAY_INTEGRITY_DISPLAY_LIMIT = 50;

export const PLAY_INTEGRITY_STATUS_FILTERS = [
  { value: "all", label: "All" },
  { value: "passed", label: "Passed" },
  { value: "failed", label: "Failed" },
];

export function isPassedStatus(filter) {
  return filter === "passed" || filter === "failed" ? filter : "all";
}

export function filterPlayIntegrityChecks(rows, status) {
  const list = Array.isArray(rows) ? rows : [];
  const mode = isPassedStatus(status);
  if (mode === "passed") return list.filter((row) => row?.passed === true);
  if (mode === "failed") return list.filter((row) => row?.passed !== true);
  return [...list];
}

/**
 * @returns {{ total:number, passed:number, failed:number, passRate:number|null,
 *   byMode:{log_only:number, enforce:number, other:number},
 *   readiness:"no_data"|"clean"|"issues" }}
 */
export function summarizePlayIntegrityChecks(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let passed = 0;
  const byMode = { log_only: 0, enforce: 0, other: 0 };
  for (const row of list) {
    if (row?.passed === true) passed += 1;
    if (row?.mode === "log_only" || row?.mode === "enforce") byMode[row.mode] += 1;
    else byMode.other += 1;
  }
  const total = list.length;
  const failed = total - passed;
  return {
    total,
    passed,
    failed,
    passRate: total ? Math.round((passed / total) * 1000) / 10 : null,
    byMode,
    readiness: total === 0 ? "no_data" : failed === 0 ? "clean" : "issues",
  };
}

export function truncateUserId(userId) {
  const value = typeof userId === "string" ? userId.trim() : "";
  if (!value) return "—";
  return value.length > 13 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function deviceVerdictsLabel(row) {
  const verdicts = row?.device_verdicts;
  if (Array.isArray(verdicts) && verdicts.length) {
    return verdicts.filter(Boolean).join(", ") || "—";
  }
  return typeof verdicts === "string" && verdicts.trim() ? verdicts : "—";
}

/** App version/versionCode if a future row logs it, else the package name. */
export function appVersionLabel(row) {
  const name = row?.version_name ?? row?.versionName ?? row?.app_version ?? row?.appVersion;
  const code = row?.version_code ?? row?.versionCode ?? row?.app_version_code;
  const parts = [];
  if (name) parts.push(String(name));
  if (code != null && code !== "") parts.push(`(${code})`);
  if (parts.length) return parts.join(" ");
  return row?.package_name ? String(row.package_name) : "—";
}

export function formatPlayIntegrityTimestamp(value) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-ZA", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function playIntegrityWindowStart(nowMs = Date.now(), days = PLAY_INTEGRITY_WINDOW_DAYS) {
  return new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
}

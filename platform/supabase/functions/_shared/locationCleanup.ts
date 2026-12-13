/**
 * Shared per-stage status reporting for the location-cleanup Edge Function
 * (P2-4). Import with a relative path, e.g. `../_shared/locationCleanup.ts`.
 *
 * Every cleanup stage reports one of:
 * - "ok"      — the stage ran (possibly affecting 0 rows)
 * - "skipped" — expected no-op: an optional archive table does not exist yet
 * - "failed"  — a real DB/RPC/network error; the overall run is not ok
 */

export type StageStatus = "ok" | "skipped" | "failed";

export interface StageResult {
  status: StageStatus;
  /** Generic failure label when status is "failed" (details stay server-side). */
  error?: string;
  /** Why the stage was skipped when status is "skipped". */
  reason?: string;
  [key: string]: unknown;
}

export type StageMap = Record<string, StageResult>;

/** Stage names reported by location-cleanup, in execution order. */
export const LOCATION_CLEANUP_STAGE_NAMES = [
  "softDelete",
  "archiveLocations",
  "archiveRoutes",
  "hardDeleteLive",
  "hardDeleteArchive",
] as const;

export type LocationCleanupStageName = (typeof LOCATION_CLEANUP_STAGE_NAMES)[number];

/** Stages before they run: a run that dies early must not report "ok". */
export function pendingStages(): Record<LocationCleanupStageName, StageResult> {
  return {
    softDelete: { status: "failed", error: "Stage did not run" },
    archiveLocations: { status: "failed", error: "Stage did not run" },
    archiveRoutes: { status: "failed", error: "Stage did not run" },
    hardDeleteLive: { status: "failed", error: "Stage did not run" },
    hardDeleteArchive: { status: "failed", error: "Stage did not run" },
  };
}

/** Best-effort message extraction from an unknown thrown / returned error. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err !== null && typeof err === "object") {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(err);
}

/**
 * True only for the expected "optional archive table is not there yet" case:
 * Postgres 42P01 (undefined_table), PostgREST PGRST205 (schema-cache table
 * missing), or the human-readable variants of the same condition. Real
 * connection/permission/constraint errors return false and stay "failed".
 */
export function isMissingTableError(err: unknown): boolean {
  if (err !== null && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (code === "42P01" || code === "PGRST205") return true;
  }
  const message = errorMessage(err).toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("schema cache")
  );
}

/**
 * Overall verdict for a stage map: ok only when no stage failed.
 * "skipped" (missing optional archive table) never fails the run.
 */
export function summarizeStages(stages: StageMap): {
  ok: boolean;
  failedStages: string[];
  skippedStages: string[];
} {
  const failedStages: string[] = [];
  const skippedStages: string[] = [];
  for (const [name, stage] of Object.entries(stages)) {
    if (stage?.status === "failed") failedStages.push(name);
    else if (stage?.status === "skipped") skippedStages.push(name);
  }
  return { ok: failedStages.length === 0, failedStages, skippedStages };
}

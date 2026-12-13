import { assertEquals } from "jsr:@std/assert@1";
import {
  errorMessage,
  isMissingTableError,
  LOCATION_CLEANUP_STAGE_NAMES,
  pendingStages,
  summarizeStages,
} from "./locationCleanup.ts";

Deno.test("isMissingTableError: recognises expected missing archive table", () => {
  assertEquals(
    isMissingTableError({ message: 'relation "patrol_locations_archive" does not exist' }),
    true,
  );
  assertEquals(isMissingTableError({ code: "42P01", message: "undefined table" }), true);
  assertEquals(
    isMissingTableError({
      code: "PGRST205",
      message: "Could not find the table 'public.patrol_locations_archive' in the schema cache",
    }),
    true,
  );
  assertEquals(isMissingTableError(new Error("table does not exist")), true);
});

Deno.test("isMissingTableError: real DB/network errors are not missing-table skips", () => {
  assertEquals(isMissingTableError({ message: "connection refused" }), false);
  assertEquals(isMissingTableError({ code: "42501", message: "permission denied" }), false);
  assertEquals(isMissingTableError(new Error("fetch failed")), false);
  assertEquals(isMissingTableError(null), false);
  assertEquals(isMissingTableError(undefined), false);
});

Deno.test("summarizeStages: all-ok and ok+skipped runs are overall ok", () => {
  assertEquals(
    summarizeStages({
      softDelete: { status: "ok" },
      archiveLocations: { status: "ok" },
      hardDeleteArchive: { status: "skipped", reason: "archive table does not exist" },
    }),
    { ok: true, failedStages: [], skippedStages: ["hardDeleteArchive"] },
  );
});

Deno.test("summarizeStages: any failed stage makes the run not ok", () => {
  const summary = summarizeStages({
    softDelete: { status: "ok" },
    archiveLocations: { status: "failed", error: "Archive failed" },
    archiveRoutes: { status: "skipped" },
    hardDeleteLive: { status: "failed", error: "Hard delete failed" },
  });
  assertEquals(summary.ok, false);
  assertEquals(summary.failedStages, ["archiveLocations", "hardDeleteLive"]);
  assertEquals(summary.skippedStages, ["archiveRoutes"]);
});

Deno.test("pendingStages: all five stages start failed/not-run, names match contract", () => {
  const stages = pendingStages();
  assertEquals(Object.keys(stages), [...LOCATION_CLEANUP_STAGE_NAMES]);
  assertEquals(summarizeStages(stages).ok, false);
  assertEquals(summarizeStages(stages).failedStages.length, 5);
});

Deno.test("errorMessage: extracts messages from Error/PostgREST-like values", () => {
  assertEquals(errorMessage(new Error("boom")), "boom");
  assertEquals(errorMessage({ message: "db exploded" }), "db exploded");
  assertEquals(errorMessage("plain string"), "plain string");
});

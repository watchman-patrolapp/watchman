import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { corsHeaders, getServiceRoleKey, requireCronSecret } from '../_shared/auth.ts';
import {
  errorMessage,
  isMissingTableError,
  pendingStages,
  summarizeStages,
  type StageMap,
  type StageResult,
} from '../_shared/locationCleanup.ts';

const HARD_DELETE_BATCH_SIZE = 200;
const HARD_DELETE_MAX_BATCHES = 50;

interface CleanupResult {
  /** Overall verdict (P2-4): false iff any stage is "failed". */
  ok: boolean;
  /** Backwards-compatible alias of `ok`. */
  success: boolean;
  stages: StageMap;
  softDeleted: number;
  archived: number;
  hardDeleted: number;
  hardDeletedLive: number;
  hardDeletedArchive: number;
  errors: string[];
}

interface HardDeleteOutcome {
  deleted: number;
  skipped: boolean;
}

async function hardDeleteOlderThan(
  supabase: SupabaseClient,
  table: 'patrol_locations' | 'patrol_locations_archive',
  cutoffIso: string,
  allowMissingTable = false,
): Promise<HardDeleteOutcome> {
  let totalDeleted = 0;

  for (let batch = 0; batch < HARD_DELETE_MAX_BATCHES; batch++) {
    const { data: rows, error: selectError } = await supabase
      .from(table)
      .select('id')
      .lt('timestamp', cutoffIso)
      .limit(HARD_DELETE_BATCH_SIZE);

    if (selectError) {
      if (allowMissingTable && isMissingTableError(selectError)) {
        console.warn(`${table} does not exist; skipping hard delete`);
        return { deleted: totalDeleted, skipped: true };
      }
      throw selectError;
    }

    if (!rows || rows.length === 0) break;

    const ids = rows.map((r) => r.id);
    const { error: deleteError } = await supabase
      .from(table)
      .delete()
      .in('id', ids);

    if (deleteError) {
      if (allowMissingTable && isMissingTableError(deleteError)) {
        console.warn(`${table} does not exist; skipping hard delete`);
        return { deleted: totalDeleted, skipped: true };
      }
      throw deleteError;
    }

    totalDeleted += ids.length;
    if (rows.length < HARD_DELETE_BATCH_SIZE) break;
  }

  return { deleted: totalDeleted, skipped: false };
}

function jsonResponse(
  body: unknown,
  headers: Record<string, string>,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req): Promise<Response> => {
  const headers = corsHeaders(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });

  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, success: false, error: 'Method not allowed' }, headers, 405);
  }

  const denied = requireCronSecret(req);
  if (denied) return denied;

  const stages: StageMap = pendingStages();
  const result: CleanupResult = {
    ok: false,
    success: false,
    stages,
    softDeleted: 0,
    archived: 0,
    hardDeleted: 0,
    hardDeletedLive: 0,
    hardDeletedArchive: 0,
    errors: [],
  };

  const markFailed = (name: string, stage: StageResult, legacyLabel: string) => {
    stages[name] = stage;
    result.errors.push(legacyLabel);
  };

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = getServiceRoleKey();

    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('location-cleanup: missing SUPABASE_URL or service role key');
      return jsonResponse(
        { ...result, error: 'Server misconfigured' },
        headers,
        500,
      );
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const now = new Date();
    const oneYearAgo = new Date(now);
    oneYearAgo.setUTCFullYear(oneYearAgo.getUTCFullYear() - 1);
    const oneYearIso = oneYearAgo.toISOString();

    // STEP 1: SOFT DELETE - Patrols ended > 7 days ago
    try {
      const sevenDaysAgo = new Date(now);
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const { data: oldPatrols, error: patrolError } = await supabase
        .from('patrol_logs')
        .select('id')
        .lt('end_time', sevenDaysAgo.toISOString())
        .is('deleted_at', null);

      if (patrolError) throw patrolError;

      if (oldPatrols && oldPatrols.length > 0) {
        const patrolIds = oldPatrols.map((p) => p.id);

        const { error: softDeleteError } = await supabase
          .from('patrol_locations')
          .update({ deleted_at: now.toISOString() })
          .in('patrol_id', patrolIds)
          .is('deleted_at', null);

        if (softDeleteError) throw softDeleteError;

        result.softDeleted = oldPatrols.length;
        console.log(`Soft deleted locations for ${oldPatrols.length} patrols`);
      }
      stages.softDelete = { status: 'ok', softDeleted: result.softDeleted };
    } catch (err) {
      console.error('Soft delete error:', errorMessage(err));
      markFailed(
        'softDelete',
        { status: 'failed', error: 'Soft delete failed', softDeleted: 0 },
        'Soft delete failed',
      );
    }

    // STEP 2: ARCHIVE - Locations > 90 days old (and <= 1 year old; older rows are purged in Step 4)
    try {
      const ninetyDaysAgo = new Date(now);
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

      const { data: oldLocations, error: fetchError } = await supabase
        .from('patrol_locations')
        .select('*')
        .lt('timestamp', ninetyDaysAgo.toISOString())
        .gte('timestamp', oneYearIso)
        .is('deleted_at', null)
        .eq('is_archived', false)
        .limit(1000);

      if (fetchError) throw fetchError;

      if (oldLocations && oldLocations.length > 0) {
        const { error: archiveInsertError } = await supabase
          .from('patrol_locations_archive')
          .insert(
            oldLocations.map((loc) => ({
              ...loc,
              original_id: loc.id,
              archived_at: now.toISOString(),
            })),
          );

        if (archiveInsertError) {
          if (isMissingTableError(archiveInsertError)) {
            // Optional archive table not provisioned yet: expected skip, not a failure.
            console.warn('Archive table does not exist; skipping archive stage');
            stages.archiveLocations = {
              status: 'skipped',
              reason: 'patrol_locations_archive table does not exist',
              archived: 0,
            };
          } else {
            throw archiveInsertError;
          }
        } else {
          const locationIds = oldLocations.map((l) => l.id);
          const { error: archiveUpdateError } = await supabase
            .from('patrol_locations')
            .update({
              is_archived: true,
              archived_at: now.toISOString(),
            })
            .in('id', locationIds);

          if (archiveUpdateError) throw archiveUpdateError;

          result.archived = oldLocations.length;
          console.log(`Archived ${oldLocations.length} locations`);
          stages.archiveLocations = { status: 'ok', archived: result.archived };
        }
      } else {
        stages.archiveLocations = { status: 'ok', archived: 0 };
      }
    } catch (err) {
      console.error('Archive error:', errorMessage(err));
      markFailed(
        'archiveLocations',
        { status: 'failed', error: 'Archive failed', archived: 0 },
        'Archive failed',
      );
    }

    // STEP 3: ARCHIVE patrol_routes (keep route summaries for history; never delete)
    try {
      const ninetyDaysAgo = new Date(now);
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

      const { error: routesError } = await supabase
        .from('patrol_routes')
        .update({
          is_archived: true,
          archived_at: now.toISOString(),
        })
        .lt('created_at', ninetyDaysAgo.toISOString())
        .eq('is_archived', false);

      if (routesError) throw routesError;

      console.log('Archived old patrol_routes');
      stages.archiveRoutes = { status: 'ok' };
    } catch (err) {
      console.error('Routes archive error:', errorMessage(err));
      markFailed(
        'archiveRoutes',
        { status: 'failed', error: 'Routes archive failed' },
        'Routes archive failed',
      );
    }

    // STEP 4a: HARD DELETE - Permanently delete raw GPS points older than 1 year (live table)
    try {
      const live = await hardDeleteOlderThan(supabase, 'patrol_locations', oneYearIso, false);
      result.hardDeletedLive = live.deleted;
      stages.hardDeleteLive = { status: 'ok', deleted: live.deleted };
    } catch (err) {
      console.error('Hard delete (live) error:', errorMessage(err));
      markFailed(
        'hardDeleteLive',
        { status: 'failed', error: 'Hard delete failed', deleted: 0 },
        'Hard delete failed',
      );
    }

    // STEP 4b: HARD DELETE - archive table (optional; missing table is an expected skip)
    try {
      const archive = await hardDeleteOlderThan(
        supabase,
        'patrol_locations_archive',
        oneYearIso,
        true,
      );
      result.hardDeletedArchive = archive.deleted;
      stages.hardDeleteArchive = archive.skipped
        ? {
            status: 'skipped',
            reason: 'patrol_locations_archive table does not exist',
            deleted: archive.deleted,
          }
        : { status: 'ok', deleted: archive.deleted };
    } catch (err) {
      console.error('Hard delete (archive) error:', errorMessage(err));
      markFailed(
        'hardDeleteArchive',
        { status: 'failed', error: 'Hard delete failed', deleted: 0 },
        'Hard delete failed',
      );
    }

    result.hardDeleted = result.hardDeletedLive + result.hardDeletedArchive;
    if (result.hardDeleted > 0) {
      console.log(
        `Hard deleted ${result.hardDeleted} raw GPS points older than 1 year (${result.hardDeletedLive} live, ${result.hardDeletedArchive} archive)`,
      );
    }

    const summary = summarizeStages(stages);
    result.ok = summary.ok;
    result.success = summary.ok;

    // 200 only when no stage failed ("skipped" optional-archive stages pass);
    // any "failed" stage is inspectable in the body AND reported as HTTP 500.
    return jsonResponse(result, headers, summary.ok ? 200 : 500);
  } catch (error) {
    console.error('Fatal location-cleanup error:', errorMessage(error));
    const summary = summarizeStages(stages);
    result.ok = summary.ok;
    result.success = summary.ok;
    if (result.errors.length === 0) result.errors.push('Internal error');
    return jsonResponse({ ...result, error: 'Internal error' }, headers, 500);
  }
});

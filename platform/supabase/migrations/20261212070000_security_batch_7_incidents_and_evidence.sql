-- =============================================================================
-- 20261212070000_security_batch_7_incidents_and_evidence.sql
-- Security Batch 7 (findings F04, F15, F21, F25, F31, F30).
--
-- Additive and idempotent: safe to re-run. Changes NO rows. It tightens the
-- write paths on public.incidents, public.profile_incidents,
-- public.incident_evidence and public.incident_acks, and adds a visibility
-- check to public.get_evidence_summary(uuid). No historical migration is edited.
--
-- F04 (High) - reporters/patrollers could change incident status:
--   incidents_update_org / incidents_delete_org allowed
--   can_view_criminal_intelligence() (patrollers/volunteers) or the reporter,
--   with WITH CHECK only on organization_id, so any of them could approve or
--   reject an incident with a direct UPDATE. Now a BEFORE INSERT/UPDATE trigger
--   reserves status, approved_*/rejected_*/rejection_reason to
--   can_moderate_incidents() (or a trusted definer/service context), INSERTs by
--   non-moderators are pinned to status='pending' with moderation columns
--   cleared, and the UPDATE/DELETE policies only admit moderators, or the
--   reporter's own still-pending rows.
-- F15 (High) - residents could reassign reporter_id / submitted_by:
--   The same trigger pins both to auth.uid() on client INSERT (non-moderators)
--   and rejects any change to them on client UPDATE (service_role / trusted
--   definers only).
-- F21 (High) - residents could forge profile_incidents links:
--   profile_incidents_insert_org (and update/delete) now also require
--   can_view_criminal_intelligence().
-- F25 (Medium) - incident_evidence could be moved to another incident:
--   The keep-owner trigger now RAISES when incident_id changes for a client
--   caller instead of silently restoring it. submitted_by / created_at keep
--   being restored in place (20261119010000 behaviour).
-- F31 (Medium) - residents could fake patrol acknowledgements:
--   incident_acks_insert_self now requires car_can_patrol(auth.uid()) OR
--   can_view_criminal_intelligence(), user_id = auth.uid(), the ack org in
--   current_org_ids(), and an approved incident in current_org_ids() - the
--   same rule as car_ack_incident.
-- F30 (Medium) - get_evidence_summary had no visibility check:
--   It now returns a zero row unless the caller can view the incident (watch
--   role in the incident's org per current_org_ids(), the reporter/submitter,
--   global/platform staff, or a trusted service context). EXECUTE stays
--   revoked from PUBLIC/anon and granted to authenticated, service_role.
--
-- "Trusted context" means current_user is service_role/postgres (i.e. the
-- SECURITY DEFINER RPCs such as approve_incident/reject_incident/car_* run as
-- their owner, and they re-check the caller's permissions themselves) or
-- auth.role() = 'service_role'. Direct authenticated-client writes run as
-- `authenticated` and are fully guarded. moderator := trusted OR
-- can_moderate_incidents(). (get_evidence_summary is itself SECURITY
-- DEFINER, so there the bypass is auth.role() = 'service_role' only.)
--
-- Requires: 20260820040000 (approved_by/at, rejected_by/at, rejection_reason),
-- 20260820060000 (can_moderate_incidents), 20261021005000 /
-- 20261123020000 (can_view_criminal_intelligence), 20261111010000
-- (car_can_patrol, incident_acks), 20261118020000 (incidents policies),
-- 20261118030000 (evidence/profile_incidents/acks policies),
-- 20261119010000 (incident_evidence_keep_owner trigger).
-- Run the whole file at once in the Supabase SQL editor: one transaction, so
-- if the closing verification fails, nothing in this file is kept.
-- =============================================================================

-- 0) Preconditions ------------------------------------------------------------
DO $pre$
DECLARE
  missing text := '';
  fn text;
  col text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.can_view_criminal_intelligence()',
    'public.can_moderate_incidents()',
    'public.current_org_ids()',
    'public.is_global_app_staff()',
    'public.is_platform_staff()',
    'public.car_can_patrol(uuid)',
    'public.is_staff_role(text)',
    'public.get_evidence_summary(uuid)',
    'auth.uid()'
  ]
  LOOP
    IF to_regprocedure(fn) IS NULL THEN
      missing := missing || fn || '; ';
    END IF;
  END LOOP;

  FOREACH col IN ARRAY ARRAY[
    'incidents.organization_id', 'incidents.status', 'incidents.reporter_id',
    'incidents.submitted_by', 'incidents.approved_by', 'incidents.approved_at',
    'incidents.rejected_by', 'incidents.rejected_at', 'incidents.rejection_reason',
    'incident_evidence.incident_id', 'incident_evidence.submitted_by',
    'incident_evidence.created_at',
    'profile_incidents.profile_id', 'profile_incidents.incident_id',
    'profile_incidents.organization_id',
    'incident_acks.incident_id', 'incident_acks.user_id',
    'incident_acks.organization_id'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = split_part(col, '.', 1)
        AND column_name = split_part(col, '.', 2)
    ) THEN
      missing := missing || col || '; ';
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'incidents'
      AND policyname = 'incidents_update_org'
  ) THEN
    missing := missing || 'run 20261118020000_incidents_resident_read_lock.sql first; ';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'incident_evidence'
      AND t.tgname = 'incident_evidence_keep_owner'
  ) THEN
    missing := missing || 'run 20261119010000_incident_evidence_keep_submitter.sql first; ';
  END IF;

  IF missing <> '' THEN
    RAISE EXCEPTION 'Security batch 7: missing prerequisites: %. Nothing was changed.', missing;
  END IF;
END
$pre$;

-- 1) F04 + F15: incidents moderation / ownership guard + policies --------------
CREATE OR REPLACE FUNCTION public.incidents_guard_ownership_moderation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_trusted boolean := current_user IN ('service_role', 'postgres', 'supabase_admin', 'supabase_auth_admin')
    OR coalesce(auth.role(), '') = 'service_role';
  v_moderator boolean;
BEGIN
  v_moderator := v_trusted OR public.can_moderate_incidents();

  IF TG_OP = 'INSERT' THEN
    IF NOT v_trusted AND auth.uid() IS NOT NULL AND NOT public.can_moderate_incidents() THEN
      -- F15: a client INSERT always reports as itself.
      NEW.reporter_id := auth.uid();
      NEW.submitted_by := auth.uid();
    END IF;
    IF NOT v_moderator THEN
      -- F04: non-moderators create pending incidents only, with no moderation stamps.
      NEW.status := 'pending';
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
      NEW.rejected_by := NULL;
      NEW.rejected_at := NULL;
      NEW.rejection_reason := NULL;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NOT v_trusted THEN
    -- F15: reporter / submitter identity is immutable for client callers.
    IF NEW.reporter_id IS DISTINCT FROM OLD.reporter_id
       OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by THEN
      RAISE EXCEPTION 'incidents: reporter_id and submitted_by cannot be changed';
    END IF;
    -- F04: only moderators may touch moderation fields. Reporters/patrollers
    -- may still edit the remaining (non-moderation) fields of their own
    -- pending rows - the RLS policy below confines them to exactly that.
    IF NOT v_moderator
       AND (
         NEW.status IS DISTINCT FROM OLD.status
         OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
         OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
         OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
         OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       ) THEN
      RAISE EXCEPTION 'incidents: only moderators can change moderation fields';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS incidents_guard_ownership_moderation ON public.incidents;
CREATE TRIGGER incidents_guard_ownership_moderation
  BEFORE INSERT OR UPDATE ON public.incidents
  FOR EACH ROW EXECUTE FUNCTION public.incidents_guard_ownership_moderation();

ALTER TABLE public.incidents ENABLE ROW LEVEL SECURITY;

-- INSERT: member of the watch reporting as themselves (the trigger pins
-- reporter_id/submitted_by to auth.uid() for non-moderators before this
-- WITH CHECK is evaluated). Moderators may file on behalf of someone else.
DROP POLICY IF EXISTS incidents_insert_org ON public.incidents;
CREATE POLICY incidents_insert_org ON public.incidents
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.can_moderate_incidents()
      OR (
        reporter_id::text = auth.uid()::text
        AND submitted_by::text = auth.uid()::text
      )
    )
  );

-- UPDATE: moderators anywhere in their working orgs; everyone else only
-- their own still-pending rows (and the trigger above rejects moderation
-- field changes by non-moderators even on those rows).
DROP POLICY IF EXISTS incidents_update_org ON public.incidents;
CREATE POLICY incidents_update_org ON public.incidents
  FOR UPDATE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.can_moderate_incidents()
      OR (
        (reporter_id::text = auth.uid()::text OR submitted_by::text = auth.uid()::text)
        AND status = 'pending'
      )
    )
  )
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.can_moderate_incidents()
      OR (
        (reporter_id::text = auth.uid()::text OR submitted_by::text = auth.uid()::text)
        AND status = 'pending'
      )
    )
  );

-- DELETE: moderators, or the reporter deleting their own pending row
-- (e.g. the resident SOS rollback path in residentSos.js).
DROP POLICY IF EXISTS incidents_delete_org ON public.incidents;
CREATE POLICY incidents_delete_org ON public.incidents
  FOR DELETE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.can_moderate_incidents()
      OR (
        (reporter_id::text = auth.uid()::text OR submitted_by::text = auth.uid()::text)
        AND status = 'pending'
      )
    )
  );

-- 2) F21: profile_incidents writes require the criminal-intelligence role -------
ALTER TABLE public.profile_incidents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable insert for authenticated users" ON public.profile_incidents;
DROP POLICY IF EXISTS "Enable update for authenticated users" ON public.profile_incidents;
DROP POLICY IF EXISTS "Enable delete for authenticated users" ON public.profile_incidents;

DROP POLICY IF EXISTS profile_incidents_insert_org ON public.profile_incidents;
CREATE POLICY profile_incidents_insert_org ON public.profile_incidents
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
  );

-- UPDATE/DELETE keep their staff-role gate and gain the same role gate on
-- both USING and WITH CHECK, so a link cannot be moved or forged by a
-- resident who somehow held a stale staff session.
DROP POLICY IF EXISTS profile_incidents_update_staff_org ON public.profile_incidents;
CREATE POLICY profile_incidents_update_staff_org ON public.profile_incidents
  FOR UPDATE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
    AND EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND public.is_staff_role(cu.role::text)
    )
  )
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
  );

DROP POLICY IF EXISTS profile_incidents_delete_staff_org ON public.profile_incidents;
CREATE POLICY profile_incidents_delete_staff_org ON public.profile_incidents
  FOR DELETE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
    AND EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND public.is_staff_role(cu.role::text)
    )
  );

REVOKE ALL ON public.profile_incidents FROM anon;

-- 3) F25: incident_evidence.incident_id is immutable for client callers --------
-- Recreate the 20261119010000 keep-owner function: submitted_by / created_at
-- are still restored in place, but rebinding the evidence to another incident
-- now raises instead of silently restoring.
CREATE OR REPLACE FUNCTION public.incident_evidence_keep_owner()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_trusted boolean := current_user IN ('service_role', 'postgres', 'supabase_admin', 'supabase_auth_admin')
    OR coalesce(auth.role(), '') = 'service_role';
BEGIN
  IF NOT v_trusted AND NEW.incident_id IS DISTINCT FROM OLD.incident_id THEN
    RAISE EXCEPTION 'incident_evidence: incident_id cannot be changed';
  END IF;
  IF NOT v_trusted THEN
    NEW.submitted_by := OLD.submitted_by;
    NEW.incident_id := OLD.incident_id;
    NEW.created_at := OLD.created_at;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS incident_evidence_keep_owner ON public.incident_evidence;
CREATE TRIGGER incident_evidence_keep_owner
  BEFORE UPDATE ON public.incident_evidence
  FOR EACH ROW EXECUTE FUNCTION public.incident_evidence_keep_owner();

-- 4) F31: incident_acks INSERT requires a patrol-capable, approved-incident ack -
ALTER TABLE public.incident_acks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS incident_acks_insert_self ON public.incident_acks;
CREATE POLICY incident_acks_insert_self ON public.incident_acks
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND organization_id IN (SELECT public.current_org_ids())
    AND (
      public.car_can_patrol(auth.uid())
      OR public.can_view_criminal_intelligence()
    )
    AND EXISTS (
      SELECT 1
      FROM public.incidents i
      WHERE i.id = incident_acks.incident_id
        AND i.status = 'approved'
        AND i.organization_id IN (SELECT public.current_org_ids())
    )
  );

REVOKE ALL ON public.incident_acks FROM anon;

-- 5) F30: get_evidence_summary visibility check ---------------------------------
-- Parameter name kept as `incident_id` so the existing uuid signature is
-- replaced in place. SECURITY DEFINER bypasses incidents RLS, so visibility
-- is re-checked here with the same rule as incident_evidence_select_visible:
-- global/platform staff, a watch-role caller in the incident's org(s), or
-- the incident's reporter/submitter. Anyone else gets one zero row.
CREATE OR REPLACE FUNCTION public.get_evidence_summary(incident_id uuid)
RETURNS TABLE (
    total_entries bigint,
    total_files bigint,
    categories jsonb,
    scene_photos_count bigint,
    suspects_count bigint,
    vehicles_count bigint,
    physical_evidence_count bigint,
    documentation_count bigint,
    contextual_intel_count bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- NOTE: no current_user check here. This function is SECURITY DEFINER, so
  -- current_user is always its owner and would make every caller "trusted".
  -- auth.role() still reflects the caller's JWT, so service_role bypasses.
  v_trusted boolean := coalesce(auth.role(), '') = 'service_role';
  v_visible boolean;
BEGIN
  v_visible := v_trusted
    OR public.is_global_app_staff()
    OR public.is_platform_staff()
    OR EXISTS (
      SELECT 1
      FROM public.incidents i
      WHERE i.id = get_evidence_summary.incident_id
        AND (
          (
            i.organization_id IN (SELECT public.current_org_ids())
            AND public.can_view_criminal_intelligence()
          )
          OR i.reporter_id::text = auth.uid()::text
          OR i.submitted_by::text = auth.uid()::text
        )
    );

  IF NOT coalesce(v_visible, false) THEN
    RETURN QUERY
    SELECT 0::bigint, 0::bigint, '{}'::jsonb, 0::bigint, 0::bigint,
           0::bigint, 0::bigint, 0::bigint, 0::bigint;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
        COUNT(*)::bigint as total_entries,
        COALESCE(SUM(array_length(ie.media_urls, 1)), 0)::bigint as total_files,
        COALESCE((
          SELECT jsonb_object_agg(cat.category, cat.n)
          FROM (
            SELECT ie2.category, COUNT(*)::bigint AS n
            FROM incident_evidence ie2
            WHERE ie2.incident_id = get_evidence_summary.incident_id
              AND ie2.category IS NOT NULL
            GROUP BY ie2.category
          ) cat
        ), '{}'::jsonb) as categories,
        COUNT(*) FILTER (WHERE ie.category = 'scene_photos')::bigint as scene_photos_count,
        COUNT(*) FILTER (WHERE ie.category = 'suspects')::bigint as suspects_count,
        COUNT(*) FILTER (WHERE ie.category = 'vehicles')::bigint as vehicles_count,
        COUNT(*) FILTER (WHERE ie.category = 'physical_evidence')::bigint as physical_evidence_count,
        COUNT(*) FILTER (WHERE ie.category = 'documentation')::bigint as documentation_count,
        COUNT(*) FILTER (WHERE ie.category = 'contextual_intel')::bigint as contextual_intel_count
    FROM incident_evidence ie
    WHERE ie.incident_id = get_evidence_summary.incident_id;
END;
$$;

REVOKE ALL ON FUNCTION public.get_evidence_summary(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_evidence_summary(uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- 6) Verification -----------------------------------------------------------------
DO $verify$
DECLARE
  problems text := '';
  r record;
  fn_def text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'incidents'
      AND t.tgname = 'incidents_guard_ownership_moderation'
      AND NOT t.tgisinternal AND t.tgenabled <> 'D'
  ) THEN
    problems := problems || 'incidents_guard_ownership_moderation trigger missing; ';
  END IF;

  fn_def := pg_get_functiondef('public.incidents_guard_ownership_moderation()'::regprocedure);
  IF fn_def NOT LIKE '%can_moderate_incidents()%' THEN
    problems := problems || 'incidents guard does not check can_moderate_incidents; ';
  END IF;
  IF fn_def NOT LIKE '%reporter_id%' OR fn_def NOT LIKE '%submitted_by%' THEN
    problems := problems || 'incidents guard does not pin reporter_id/submitted_by; ';
  END IF;

  -- incidents UPDATE/DELETE must be moderator-or-own-pending now.
  FOR r IN
    SELECT policyname, qual FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'incidents'
      AND policyname IN ('incidents_update_org', 'incidents_delete_org')
  LOOP
    IF r.qual NOT LIKE '%can_moderate_incidents%' THEN
      problems := problems || r.policyname || ' missing moderator gate; ';
    END IF;
    IF r.qual NOT LIKE '%pending%' THEN
      problems := problems || r.policyname || ' missing own-pending limit; ';
    END IF;
    IF r.qual LIKE '%can_view_criminal_intelligence%' THEN
      problems := problems || r.policyname || ' still admits can_view_criminal_intelligence alone; ';
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'incidents'
      AND policyname IN ('incidents_update_org', 'incidents_delete_org')
  ) THEN
    problems := problems || 'incidents update/delete policies missing; ';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'incidents'
      AND policyname = 'incidents_insert_org'
      AND with_check LIKE '%reporter_id%' AND with_check LIKE '%can_moderate_incidents%'
  ) THEN
    problems := problems || 'incidents_insert_org missing self-report check; ';
  END IF;

  -- F21
  FOR r IN
    SELECT policyname, qual, with_check FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profile_incidents'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
  LOOP
    IF coalesce(r.qual, '') NOT LIKE '%can_view_criminal_intelligence%'
       AND coalesce(r.with_check, '') NOT LIKE '%can_view_criminal_intelligence%'
       AND coalesce(r.qual, '') NOT LIKE '%can_view_criminal_intelligence%' THEN
      problems := problems || 'profile_incidents.' || r.policyname || ' missing role gate; ';
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profile_incidents'
      AND policyname = 'profile_incidents_insert_org'
      AND with_check LIKE '%can_view_criminal_intelligence%'
  ) THEN
    problems := problems || 'profile_incidents_insert_org missing role gate; ';
  END IF;

  -- F25
  fn_def := pg_get_functiondef('public.incident_evidence_keep_owner()'::regprocedure);
  IF fn_def NOT LIKE '%incident_id cannot be changed%' THEN
    problems := problems || 'incident_evidence_keep_owner does not reject incident_id changes; ';
  END IF;

  -- F31
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'incident_acks'
      AND policyname = 'incident_acks_insert_self'
      AND with_check LIKE '%car_can_patrol%'
      AND with_check LIKE '%can_view_criminal_intelligence%'
      AND with_check LIKE '%approved%'
  ) THEN
    problems := problems || 'incident_acks_insert_self missing patrol/approved gates; ';
  END IF;

  -- F30
  fn_def := pg_get_functiondef('public.get_evidence_summary(uuid)'::regprocedure);
  IF fn_def NOT LIKE '%can_view_criminal_intelligence()%' THEN
    problems := problems || 'get_evidence_summary does not check can_view_criminal_intelligence; ';
  END IF;
  IF fn_def NOT LIKE '%reporter_id%' OR fn_def NOT LIKE '%submitted_by%' THEN
    problems := problems || 'get_evidence_summary does not check reporter/submitter; ';
  END IF;
  IF has_function_privilege('anon', 'public.get_evidence_summary(uuid)', 'EXECUTE')
     OR has_function_privilege('public', 'public.get_evidence_summary(uuid)', 'EXECUTE') THEN
    problems := problems || 'anon/PUBLIC can execute get_evidence_summary; ';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'Security batch 7: verification failed: %', problems;
  ELSE
    RAISE NOTICE 'OK: security_batch_7_incidents_and_evidence verified';
  END IF;
END
$verify$;

-- Security Batch 1 (findings F09, F08, F11, F10, F36, F37).
--
-- Removes the leftover membership-only `<table>_org` policies created
-- dynamically by 20260815029000_page_isolation_hotspots_global.sql on
-- sos_alerts, patrol_slots, patrol_logs, active_patrols, patrol_locations,
-- patrol_routes, resident_report_events and profile_match_queue, and replaces
-- them with role-appropriate, org-scoped policies. Additive and idempotent;
-- does not edit any historical migration.

-- ---------------------------------------------------------------------------
-- Pre-check: every referenced table / column / helper must exist.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  missing text := '';
  t text;
  fn text;
  col record;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'sos_alerts', 'patrol_slots', 'patrol_logs', 'active_patrols',
    'patrol_locations', 'patrol_routes', 'profile_match_queue',
    'resident_report_events', 'users', 'incidents', 'organizations',
    'organization_members'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      missing := missing || format(' table public.%s;', t);
    END IF;
  END LOOP;

  FOREACH fn IN ARRAY ARRAY[
    'public.current_org_ids()',
    'public.is_sos_responder()',
    'public.is_global_app_staff()',
    'public.is_platform_staff()',
    'public.is_staff_role(text)',
    'public.can_view_criminal_intelligence()',
    'public.is_sos_history_manager()',
    'auth.uid()'
  ]
  LOOP
    IF to_regprocedure(fn) IS NULL THEN
      missing := missing || format(' function %s;', fn);
    END IF;
  END LOOP;

  FOR col IN
    SELECT * FROM (VALUES
      ('sos_alerts', 'resident_id'), ('sos_alerts', 'organization_id'),
      ('sos_alerts', 'incident_id'),
      ('patrol_slots', 'volunteer_uid'), ('patrol_slots', 'organization_id'),
      ('patrol_logs', 'user_id'), ('patrol_logs', 'organization_id'),
      ('active_patrols', 'user_id'), ('active_patrols', 'organization_id'),
      ('patrol_locations', 'user_id'),
      ('patrol_routes', 'user_id'), ('patrol_routes', 'organization_id'),
      ('profile_match_queue', 'organization_id'),
      ('resident_report_events', 'reporter_id'),
      ('resident_report_events', 'incident_id')
    ) AS v(table_name, column_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = col.table_name
        AND column_name = col.column_name
    ) THEN
      missing := missing || format(' column public.%s.%s;', col.table_name, col.column_name);
    END IF;
  END LOOP;

  IF missing <> '' THEN
    RAISE EXCEPTION 'security_batch_1_rls pre-check failed, missing:%', missing;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Drop all leftover *_org policies (32) plus the pre-29000 legacy
-- patrol_locations / patrol_routes policies that 29000 only dropped when an
-- organization_id column existed (admin/committee view-all had no org scope).
-- ---------------------------------------------------------------------------
ALTER TABLE public.sos_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patrol_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patrol_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.active_patrols ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patrol_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patrol_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profile_match_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.resident_report_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sos_alerts_select_org ON public.sos_alerts;
DROP POLICY IF EXISTS sos_alerts_insert_org ON public.sos_alerts;
DROP POLICY IF EXISTS sos_alerts_update_org ON public.sos_alerts;
DROP POLICY IF EXISTS sos_alerts_delete_org ON public.sos_alerts;

DROP POLICY IF EXISTS patrol_slots_select_org ON public.patrol_slots;
DROP POLICY IF EXISTS patrol_slots_insert_org ON public.patrol_slots;
DROP POLICY IF EXISTS patrol_slots_update_org ON public.patrol_slots;
DROP POLICY IF EXISTS patrol_slots_delete_org ON public.patrol_slots;

DROP POLICY IF EXISTS patrol_logs_select_org ON public.patrol_logs;
DROP POLICY IF EXISTS patrol_logs_insert_org ON public.patrol_logs;
DROP POLICY IF EXISTS patrol_logs_update_org ON public.patrol_logs;
DROP POLICY IF EXISTS patrol_logs_delete_org ON public.patrol_logs;

DROP POLICY IF EXISTS active_patrols_select_org ON public.active_patrols;
DROP POLICY IF EXISTS active_patrols_insert_org ON public.active_patrols;
DROP POLICY IF EXISTS active_patrols_update_org ON public.active_patrols;
DROP POLICY IF EXISTS active_patrols_delete_org ON public.active_patrols;

DROP POLICY IF EXISTS patrol_locations_select_org ON public.patrol_locations;
DROP POLICY IF EXISTS patrol_locations_insert_org ON public.patrol_locations;
DROP POLICY IF EXISTS patrol_locations_update_org ON public.patrol_locations;
DROP POLICY IF EXISTS patrol_locations_delete_org ON public.patrol_locations;

DROP POLICY IF EXISTS patrol_routes_select_org ON public.patrol_routes;
DROP POLICY IF EXISTS patrol_routes_insert_org ON public.patrol_routes;
DROP POLICY IF EXISTS patrol_routes_update_org ON public.patrol_routes;
DROP POLICY IF EXISTS patrol_routes_delete_org ON public.patrol_routes;

DROP POLICY IF EXISTS profile_match_queue_select_org ON public.profile_match_queue;
DROP POLICY IF EXISTS profile_match_queue_insert_org ON public.profile_match_queue;
DROP POLICY IF EXISTS profile_match_queue_update_org ON public.profile_match_queue;
DROP POLICY IF EXISTS profile_match_queue_delete_org ON public.profile_match_queue;

DROP POLICY IF EXISTS resident_report_events_select_org ON public.resident_report_events;
DROP POLICY IF EXISTS resident_report_events_insert_org ON public.resident_report_events;
DROP POLICY IF EXISTS resident_report_events_update_org ON public.resident_report_events;
DROP POLICY IF EXISTS resident_report_events_delete_org ON public.resident_report_events;

DROP POLICY IF EXISTS "Users can view their own patrol locations" ON public.patrol_locations;
DROP POLICY IF EXISTS "Users can insert their own patrol locations" ON public.patrol_locations;
DROP POLICY IF EXISTS "Users can update their own patrol locations" ON public.patrol_locations;
DROP POLICY IF EXISTS "Users can delete their own patrol locations" ON public.patrol_locations;
DROP POLICY IF EXISTS "Admins and committee can view all patrol locations" ON public.patrol_locations;
DROP POLICY IF EXISTS "Admins and committee can view all patrol routes" ON public.patrol_routes;

-- Staff predicate used below (inline, matching resident_report_events style):
--   public.is_global_app_staff() OR public.is_platform_staff()
--   OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
--              AND public.is_staff_role(cu.role::text))
-- Patrol/intelligence read predicate:
--   public.can_view_criminal_intelligence() (volunteer, patroller,
--   investigator, committee, nw_admin, admin, technical_support, ...)

-- ---------------------------------------------------------------------------
-- F09 / F36 / F37 — sos_alerts
-- App check (platform/web/src/utils/residentSos.js): triggerResidentSos always
-- inserts resident_id = user.id; no responder-for-another-resident insert
-- exists (board updates go through sos_alerts UPDATE / SECURITY DEFINER RPCs).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS sos_alerts_select_board ON public.sos_alerts;
CREATE POLICY sos_alerts_select_board ON public.sos_alerts
  FOR SELECT TO authenticated
  USING (
    resident_id = auth.uid()
    OR (
      public.is_sos_responder()
      AND (
        public.is_global_app_staff()
        OR public.is_platform_staff()
        OR organization_id IN (SELECT public.current_org_ids())
        OR EXISTS (
          SELECT 1 FROM public.incidents i
          WHERE i.id = sos_alerts.incident_id
            AND i.organization_id IN (SELECT public.current_org_ids())
        )
      )
    )
  );

-- F36: only the resident themself may insert (org stamped by trigger first).
DROP POLICY IF EXISTS sos_alerts_insert_self ON public.sos_alerts;
CREATE POLICY sos_alerts_insert_self ON public.sos_alerts
  FOR INSERT TO authenticated
  WITH CHECK (
    resident_id = auth.uid()
    AND organization_id IN (SELECT public.current_org_ids())
  );

-- F37 (policy half): responders only, org-scoped (restated from 20260820060000).
DROP POLICY IF EXISTS sos_alerts_update_responders ON public.sos_alerts;
CREATE POLICY sos_alerts_update_responders ON public.sos_alerts
  FOR UPDATE TO authenticated
  USING (
    public.is_sos_responder()
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR organization_id IN (SELECT public.current_org_ids())
      OR EXISTS (
        SELECT 1 FROM public.incidents i
        WHERE i.id = sos_alerts.incident_id
          AND i.organization_id IN (SELECT public.current_org_ids())
      )
    )
  )
  WITH CHECK (
    public.is_sos_responder()
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR organization_id IN (SELECT public.current_org_ids())
    )
  );

-- sos_alerts_delete_managers (20260815048000) is left untouched.

-- F37 (trigger half): responders may acknowledge/resolve/escalate, never
-- reassign the alert to another resident, org or incident.
CREATE OR REPLACE FUNCTION public.sos_alerts_guard_identity_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- service_role / direct SQL (migrations, definer RPCs) have no end-user uid.
  IF auth.uid() IS NULL OR current_user = 'service_role' THEN
    RETURN NEW;
  END IF;
  IF NEW.resident_id IS DISTINCT FROM OLD.resident_id
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.incident_id IS DISTINCT FROM OLD.incident_id THEN
    RAISE EXCEPTION 'SOS alert identity columns (resident_id, organization_id, incident_id) may not be modified'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sos_alerts_guard_identity_columns() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sos_alerts_guard_identity_columns() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sos_alerts_guard_identity_columns() TO service_role;

DROP TRIGGER IF EXISTS sos_alerts_guard_identity_columns ON public.sos_alerts;
CREATE TRIGGER sos_alerts_guard_identity_columns
  BEFORE UPDATE ON public.sos_alerts
  FOR EACH ROW EXECUTE FUNCTION public.sos_alerts_guard_identity_columns();

-- ---------------------------------------------------------------------------
-- F08 — patrol_slots (volunteer_uid is the owner column)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS patrol_slots_select_scope ON public.patrol_slots;
CREATE POLICY patrol_slots_select_scope ON public.patrol_slots
  FOR SELECT TO authenticated
  USING (
    volunteer_uid = auth.uid()
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND public.can_view_criminal_intelligence()
    )
  );

DROP POLICY IF EXISTS patrol_slots_insert_own ON public.patrol_slots;
CREATE POLICY patrol_slots_insert_own ON public.patrol_slots
  FOR INSERT TO authenticated
  WITH CHECK (
    volunteer_uid = auth.uid()
    AND organization_id IN (SELECT public.current_org_ids())
  );

DROP POLICY IF EXISTS patrol_slots_update_own_staff ON public.patrol_slots;
CREATE POLICY patrol_slots_update_own_staff ON public.patrol_slots
  FOR UPDATE TO authenticated
  USING (
    (
      volunteer_uid = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
    AND organization_id IN (SELECT public.current_org_ids())
  )
  WITH CHECK (
    (
      volunteer_uid = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
    AND organization_id IN (SELECT public.current_org_ids())
  );

DROP POLICY IF EXISTS patrol_slots_delete_own_staff ON public.patrol_slots;
CREATE POLICY patrol_slots_delete_own_staff ON public.patrol_slots
  FOR DELETE TO authenticated
  USING (
    volunteer_uid = auth.uid()
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND (
        public.is_global_app_staff()
        OR public.is_platform_staff()
        OR EXISTS (
          SELECT 1 FROM public.users cu
          WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
        )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- F08 — active_patrols (user_id is the owner column; live roster/GPS-adjacent)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS active_patrols_select_scope ON public.active_patrols;
CREATE POLICY active_patrols_select_scope ON public.active_patrols
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND public.can_view_criminal_intelligence()
    )
  );

DROP POLICY IF EXISTS active_patrols_insert_own ON public.active_patrols;
CREATE POLICY active_patrols_insert_own ON public.active_patrols
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND organization_id IN (SELECT public.current_org_ids())
  );

DROP POLICY IF EXISTS active_patrols_update_own_staff ON public.active_patrols;
CREATE POLICY active_patrols_update_own_staff ON public.active_patrols
  FOR UPDATE TO authenticated
  USING (
    (
      user_id = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
    AND organization_id IN (SELECT public.current_org_ids())
  )
  WITH CHECK (
    (
      user_id = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
    AND organization_id IN (SELECT public.current_org_ids())
  );

DROP POLICY IF EXISTS active_patrols_delete_own_staff ON public.active_patrols;
CREATE POLICY active_patrols_delete_own_staff ON public.active_patrols
  FOR DELETE TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND (
        public.is_global_app_staff()
        OR public.is_platform_staff()
        OR EXISTS (
          SELECT 1 FROM public.users cu
          WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
        )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- F08 — patrol_logs (user_id owner; written by end_patrol RPC and by
-- AdminDashboard staff ending another user's patrol)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS patrol_logs_select_scope ON public.patrol_logs;
CREATE POLICY patrol_logs_select_scope ON public.patrol_logs
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND public.can_view_criminal_intelligence()
    )
  );

DROP POLICY IF EXISTS patrol_logs_insert_own_staff ON public.patrol_logs;
CREATE POLICY patrol_logs_insert_own_staff ON public.patrol_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      user_id = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  );

DROP POLICY IF EXISTS patrol_logs_update_staff ON public.patrol_logs;
CREATE POLICY patrol_logs_update_staff ON public.patrol_logs
  FOR UPDATE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  )
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  );

DROP POLICY IF EXISTS patrol_logs_delete_staff ON public.patrol_logs;
CREATE POLICY patrol_logs_delete_staff ON public.patrol_logs
  FOR DELETE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  );

-- ---------------------------------------------------------------------------
-- F08 — patrol_locations (user_id owner; live GPS. No organization_id
-- reference: the column is not guaranteed by the migration chain, so staff
-- visibility is scoped via the patrol owner's org instead.)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS patrol_locations_select_scope ON public.patrol_locations;
CREATE POLICY patrol_locations_select_scope ON public.patrol_locations
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      public.can_view_criminal_intelligence()
      AND EXISTS (
        SELECT 1 FROM public.users ou
        WHERE ou.id = patrol_locations.user_id
          AND ou.organization_id IN (SELECT public.current_org_ids())
      )
    )
  );

DROP POLICY IF EXISTS patrol_locations_insert_own ON public.patrol_locations;
CREATE POLICY patrol_locations_insert_own ON public.patrol_locations
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS patrol_locations_update_own ON public.patrol_locations;
CREATE POLICY patrol_locations_update_own ON public.patrol_locations
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS patrol_locations_delete_own ON public.patrol_locations;
CREATE POLICY patrol_locations_delete_own ON public.patrol_locations
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- F08 — patrol_routes (user_id owner; no current web writer — analytics /
-- admin read history, staff manage)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS patrol_routes_select_scope ON public.patrol_routes;
CREATE POLICY patrol_routes_select_scope ON public.patrol_routes
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND public.can_view_criminal_intelligence()
    )
  );

DROP POLICY IF EXISTS patrol_routes_insert_own_staff ON public.patrol_routes;
CREATE POLICY patrol_routes_insert_own_staff ON public.patrol_routes
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      user_id = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  );

DROP POLICY IF EXISTS patrol_routes_update_own_staff ON public.patrol_routes;
CREATE POLICY patrol_routes_update_own_staff ON public.patrol_routes
  FOR UPDATE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      user_id = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  )
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      user_id = auth.uid()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  );

DROP POLICY IF EXISTS patrol_routes_delete_staff ON public.patrol_routes;
CREATE POLICY patrol_routes_delete_staff ON public.patrol_routes
  FOR DELETE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid() AND public.is_staff_role(cu.role::text)
      )
    )
  );

-- ---------------------------------------------------------------------------
-- F11 — resident_report_events: only the *_org leftovers are dropped above.
-- The tighter policies from 20260815051000 / 20260815052000
-- (resident_report_events_select_scope, _insert_reporter, _insert_staff)
-- are intentionally left intact; there is no UPDATE/DELETE policy for
-- authenticated. Verified in the closing block.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- F10 — profile_match_queue: intelligence-role gated, org-scoped.
-- Helper: public.can_view_criminal_intelligence() (20261021005000, above).
-- INSERT also allows the reporter of the source incident (org-scoped):
-- IncidentForm.jsx calls createMatchQueueEntries() for any reporter whose
-- evidence produced a match, and that failure mode is otherwise a silently
-- lost queue entry. SELECT/UPDATE/DELETE remain intelligence-only.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS profile_match_queue_select_intelligence ON public.profile_match_queue;
CREATE POLICY profile_match_queue_select_intelligence ON public.profile_match_queue
  FOR SELECT TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
  );

DROP POLICY IF EXISTS profile_match_queue_insert_intelligence ON public.profile_match_queue;
CREATE POLICY profile_match_queue_insert_intelligence ON public.profile_match_queue
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (
      public.can_view_criminal_intelligence()
      OR EXISTS (
        SELECT 1 FROM public.incidents i
        WHERE i.id = profile_match_queue.source_incident_id
          AND i.organization_id IN (SELECT public.current_org_ids())
          AND (i.reporter_id = auth.uid() OR i.submitted_by = auth.uid())
      )
    )
  );

DROP POLICY IF EXISTS profile_match_queue_update_intelligence ON public.profile_match_queue;
CREATE POLICY profile_match_queue_update_intelligence ON public.profile_match_queue
  FOR UPDATE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
  )
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
  );

DROP POLICY IF EXISTS profile_match_queue_delete_intelligence ON public.profile_match_queue;
CREATE POLICY profile_match_queue_delete_intelligence ON public.profile_match_queue
  FOR DELETE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND public.can_view_criminal_intelligence()
  );

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  leftover text;
  required text;
BEGIN
  SELECT string_agg(format('%s.%s', tablename, policyname), ', ')
    INTO leftover
  FROM pg_policies
  WHERE schemaname = 'public'
    AND (
      (tablename = 'sos_alerts' AND policyname IN (
        'sos_alerts_select_org', 'sos_alerts_insert_org',
        'sos_alerts_update_org', 'sos_alerts_delete_org'))
      OR (tablename = 'patrol_slots' AND policyname IN (
        'patrol_slots_select_org', 'patrol_slots_insert_org',
        'patrol_slots_update_org', 'patrol_slots_delete_org'))
      OR (tablename = 'patrol_logs' AND policyname IN (
        'patrol_logs_select_org', 'patrol_logs_insert_org',
        'patrol_logs_update_org', 'patrol_logs_delete_org'))
      OR (tablename = 'active_patrols' AND policyname IN (
        'active_patrols_select_org', 'active_patrols_insert_org',
        'active_patrols_update_org', 'active_patrols_delete_org'))
      OR (tablename = 'patrol_locations' AND policyname IN (
        'patrol_locations_select_org', 'patrol_locations_insert_org',
        'patrol_locations_update_org', 'patrol_locations_delete_org'))
      OR (tablename = 'patrol_routes' AND policyname IN (
        'patrol_routes_select_org', 'patrol_routes_insert_org',
        'patrol_routes_update_org', 'patrol_routes_delete_org'))
      OR (tablename = 'profile_match_queue' AND policyname IN (
        'profile_match_queue_select_org', 'profile_match_queue_insert_org',
        'profile_match_queue_update_org', 'profile_match_queue_delete_org'))
      OR (tablename = 'resident_report_events' AND policyname IN (
        'resident_report_events_select_org', 'resident_report_events_insert_org',
        'resident_report_events_update_org', 'resident_report_events_delete_org'))
    );

  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'security_batch_1_rls verification failed, leftover *_org policies: %', leftover;
  END IF;

  -- F11 tighter policies must still be intact.
  FOREACH required IN ARRAY ARRAY[
    'resident_report_events_select_scope',
    'resident_report_events_insert_reporter',
    'resident_report_events_insert_staff',
    'sos_alerts_delete_managers'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND policyname = required
    ) THEN
      RAISE EXCEPTION 'security_batch_1_rls verification failed, missing required policy: %', required;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'sos_alerts_guard_identity_columns'
      AND tgrelid = 'public.sos_alerts'::regclass
  ) THEN
    RAISE EXCEPTION 'security_batch_1_rls verification failed, missing sos identity guard trigger';
  END IF;

  RAISE NOTICE 'OK: security_batch_1_rls verified';
END $$;

NOTIFY pgrst, 'reload schema';

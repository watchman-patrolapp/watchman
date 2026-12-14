-- Technical support sees no patrol GPS in the admin Live Patrol Map /
-- Patrol route history, while global admin (same active org) sees points.
-- The same defect blocks nw_admin and committee patrol-GPS reads: they pass
-- can_view_criminal_intelligence() and resolve their own org through
-- current_org_ids() exactly like admin, so only the invoker-side EXISTS below
-- stands between them and their own org's points. (Precedent for this exact
-- failure mode: 20260328130000_criminal_profiles_delete_rls_bypass_users.sql.)
--
-- Root cause: patrol_locations_select_scope (20261211010000, F08) gates staff
-- reads on can_view_criminal_intelligence() AND an EXISTS over public.users
-- (the patrol owner's row). The helpers are SECURITY DEFINER and treat
-- 'admin' and 'technical_support' identically (is_global_app_staff includes
-- both; current_org_ids() resolves the same working org for both), but the
-- EXISTS subquery in the policy expression runs as the CALLER under RLS on
-- public.users — where the support (platform_ops) account cannot see other
-- users' rows, so the EXISTS is false and every GPS row is filtered out.
-- Global admin passes that users-visibility check, hence the difference.
--
-- Fix (additive, idempotent; supersedes the policies from 20261211010000,
-- which is left untouched): move the owner-org check into a SECURITY
-- DEFINER helper (runs as owner, bypassing the caller's users-row
-- visibility) and keep the can_view_criminal_intelligence() gate in the
-- policy, so access is unchanged for every other role — residents and
-- non-staff callers still see only their own locations.
--
-- Global staff scope: is_global_app_staff() ('admin' + 'technical_support')
-- are global profiles who "can see every organization"
-- (20260815026000 header), but the Batch 1 reads pin them to
-- current_org_ids(), i.e. only their server-side working/active org — so an
-- org selected or viewed in the panel that differs from the stored active
-- org shows no GPS. The helper therefore returns true for global app staff
-- for any patrol owner, and the sibling read policies the maps depend on
-- (active_patrols roster, patrol_logs history list, patrol_routes geojson)
-- gain the same global-staff clause. nw_admin/committee/patroller remain
-- pinned to their own orgs through current_org_ids(); residents unchanged.

DO $pre$
BEGIN
  IF to_regclass('public.patrol_locations') IS NULL
     OR to_regclass('public.active_patrols') IS NULL
     OR to_regclass('public.patrol_logs') IS NULL
     OR to_regclass('public.patrol_routes') IS NULL
     OR to_regprocedure('public.current_org_ids()') IS NULL
     OR to_regprocedure('public.can_view_criminal_intelligence()') IS NULL
     OR to_regprocedure('public.is_global_app_staff()') IS NULL THEN
    RAISE EXCEPTION 'support_patrol_locations_visibility: prerequisite table/functions missing';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- patrol_owner_in_caller_orgs: true for global app staff ('admin' /
-- 'technical_support') for any patrol owner, otherwise true when the
-- patrol owner's organisation is one of the caller's current orgs.
-- SECURITY DEFINER so the public.users lookup is not filtered by the
-- caller's RLS on users (the pre-existing helpers read users the same way);
-- exposes only the boolean, no row data.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.patrol_owner_in_caller_orgs(p_user_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.is_global_app_staff()
    OR EXISTS (
      SELECT 1
      FROM public.users ou
      WHERE ou.id::text = p_user_id
        AND ou.organization_id::text IN (SELECT o::text FROM public.current_org_ids() AS o)
    );
$$;

REVOKE ALL ON FUNCTION public.patrol_owner_in_caller_orgs(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.patrol_owner_in_caller_orgs(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- patrol_locations SELECT: same gate as 20261211010000, with the owner-org
-- EXISTS evaluated inside the definer helper instead of under caller RLS.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS patrol_locations_select_scope ON public.patrol_locations;
CREATE POLICY patrol_locations_select_scope ON public.patrol_locations
  FOR SELECT TO authenticated
  USING (
    user_id::text = auth.uid()::text
    OR (
      public.can_view_criminal_intelligence()
      AND public.patrol_owner_in_caller_orgs(user_id::text)
    )
  );

-- ---------------------------------------------------------------------------
-- Sibling reads the two map views depend on: same Batch 1 gates, plus the
-- global-staff clause so 'admin' / 'technical_support' can read any org's
-- roster/logs/routes they select or view, while every other role stays
-- pinned to current_org_ids() (own orgs only).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS active_patrols_select_scope ON public.active_patrols;
CREATE POLICY active_patrols_select_scope ON public.active_patrols
  FOR SELECT TO authenticated
  USING (
    user_id::text = auth.uid()::text
    OR public.is_global_app_staff()
    OR (
      organization_id::text IN (SELECT o::text FROM public.current_org_ids() AS o)
      AND public.can_view_criminal_intelligence()
    )
  );

DROP POLICY IF EXISTS patrol_logs_select_scope ON public.patrol_logs;
CREATE POLICY patrol_logs_select_scope ON public.patrol_logs
  FOR SELECT TO authenticated
  USING (
    user_id::text = auth.uid()::text
    OR public.is_global_app_staff()
    OR (
      organization_id::text IN (SELECT o::text FROM public.current_org_ids() AS o)
      AND public.can_view_criminal_intelligence()
    )
  );

DROP POLICY IF EXISTS patrol_routes_select_scope ON public.patrol_routes;
CREATE POLICY patrol_routes_select_scope ON public.patrol_routes
  FOR SELECT TO authenticated
  USING (
    user_id::text = auth.uid()::text
    OR public.is_global_app_staff()
    OR (
      organization_id::text IN (SELECT o::text FROM public.current_org_ids() AS o)
      AND public.can_view_criminal_intelligence()
    )
  );

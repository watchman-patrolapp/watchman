-- Security Batch 2 (finding F18, Critical).
--
-- public.assign_resident_to_neighborhood(uuid, uuid) let any patroller
-- (is_resident_staff_verifier() includes the public self-signup 'patroller'
-- role) move ANY user -- including another watch's nw_admin -- into the
-- caller's own watch: it deleted the victim's other nw_group memberships,
-- upserted them 'active' in the destination (mapping users.role onto
-- member_role, so an nw_admin stayed nw_admin), and rewrote
-- users.organization_id / active_organization_id. It never checked
-- resident_in_caller_scope() on the target.
--
-- This file replaces only that function (latest body: 20261123020000) with:
--   * caller must administer the destination org: platform/global staff,
--     that org's nw_admin (is_org_nw_admin), or that org's committee.
--     Plain patrollers (and everyone else) are refused, even though they
--     may still verify residents via verify_resident_as_staff().
--   * target must be in the caller's scope
--     (resident_in_caller_scope()), OR have a pending join request for the
--     destination org (organization_members status 'pending', role
--     resident/patroller) that the caller may approve under the same rule
--     as review_watch_join (can_review_organization_requests() or the
--     destination's nw_admin, or platform/global staff). A pending request
--     does not let a non-global caller pull someone who is already active
--     in another watch. An active user of another watch outside caller
--     scope can therefore never be grabbed.
--   * member_role is never copied from an arbitrary users.role: a new
--     destination membership is 'patroller' only for patroller/volunteer/
--     investigator accounts and 'resident' otherwise -- nw_admin, committee
--     and security_admin are never granted from the old role. A privileged
--     role the user ALREADY holds in the destination org is preserved (the
--     AdminResidents promote/sync flows update member_role via
--     admin_set_user_role first, then sync here).
--   * other nw_group memberships are removed on a move EXCEPT another
--     watch's nw_admin membership, which is never stripped here.
--
-- Legitimate callers (platform/web) keep working: AdminResidents.jsx and
-- UserManagement.jsx call this as nw_admin/committee/global staff for
-- in-scope residents (link-after-verify, move household, sync after a role
-- change), and review_patroller_role_request() calls it as the watch's
-- nw_admin for an in-scope resident. Patroller verify-then-link in
-- AdminResidents now fails on the link step only (that UI already treats a
-- link failure after verify as a warning); patrollers were never supposed
-- to move accounts between watches.
--
-- Additive and idempotent. Does not edit any historical migration and does
-- not touch live Supabase by itself (apply by hand like the others; see
-- platform/docs/MIGRATION_STATUS.md).

-- ---------------------------------------------------------------------------
-- Pre-check: list everything missing at once; change nothing if any is missing.
-- ---------------------------------------------------------------------------
DO $pre$
DECLARE
  missing text[] := ARRAY[]::text[];
  r record;
  fn text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('public', 'users', 'id'), ('public', 'users', 'role'),
      ('public', 'users', 'organization_id'), ('public', 'users', 'active_organization_id'),
      ('public', 'users', 'home_suburb_id'),
      ('public', 'organizations', 'id'), ('public', 'organizations', 'name'),
      ('public', 'organizations', 'type'), ('public', 'organizations', 'status'),
      ('public', 'organizations', 'primary_suburb_id'),
      ('public', 'organization_members', 'organization_id'),
      ('public', 'organization_members', 'user_id'),
      ('public', 'organization_members', 'member_role'),
      ('public', 'organization_members', 'status'),
      ('public', 'resident_profiles', 'user_id'), ('public', 'resident_profiles', 'updated_at')
    ) AS t(s, tbl, col)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = r.s AND c.table_name = r.tbl AND c.column_name = r.col
    ) THEN
      missing := missing || format('%s.%s column', r.tbl, r.col);
    END IF;
  END LOOP;

  -- The function being replaced: exact signature (CREATE OR REPLACE needs it).
  IF to_regprocedure('public.assign_resident_to_neighborhood(uuid,uuid)') IS NULL THEN
    missing := missing || 'public.assign_resident_to_neighborhood(uuid,uuid) function'::text;
  END IF;

  -- Helpers the new body calls: matched by name.
  FOREACH fn IN ARRAY ARRAY[
    'resident_in_caller_scope', 'is_global_app_staff', 'is_platform_staff',
    'is_org_nw_admin', 'can_review_organization_requests', 'normalized_app_role',
    'current_org_ids', 'working_organization_id'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = fn
    ) THEN
      missing := missing || (fn || '() function');
    END IF;
  END LOOP;

  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Security batch 2 (assign_resident_to_neighborhood): not applied, missing %. Nothing was changed.',
      array_to_string(missing, ', ');
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- assign_resident_to_neighborhood: destination-admin + caller-scope gate,
-- pending-join-request path, safe member_role mapping (F18).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assign_resident_to_neighborhood(
  p_resident_user_id uuid,
  p_organization_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller uuid := auth.uid();
  org_id uuid;
  suburb_id uuid;
  org_name text;
  raw_role text;
  target_role text;
  is_global boolean;
  caller_can_admin_dest boolean;
  in_scope boolean;
  has_pending_request boolean;
  has_active_other_watch boolean;
  existing_dest_role text;
  member_role_out text;
BEGIN
  IF caller IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF p_resident_user_id IS NULL THEN
    RAISE EXCEPTION 'Resident is required';
  END IF;

  is_global := public.is_global_app_staff() OR public.is_platform_staff();

  org_id := COALESCE(p_organization_id, public.working_organization_id());
  IF org_id IS NULL THEN
    RAISE EXCEPTION 'Select a neighborhood first';
  END IF;

  SELECT o.id, o.primary_suburb_id, o.name
    INTO org_id, suburb_id, org_name
  FROM public.organizations o
  WHERE o.id = org_id
    AND o.type = 'nw_group'
    AND o.status IS DISTINCT FROM 'suspended';

  IF org_id IS NULL THEN
    RAISE EXCEPTION 'Neighborhood not found';
  END IF;

  -- The caller must administer the destination org: platform/global staff,
  -- its nw_admin, or its committee. A plain patroller (a public self-signup
  -- role that is_resident_staff_verifier() accepts for verification) can no
  -- longer move accounts between watches.
  caller_can_admin_dest := is_global
    OR public.is_org_nw_admin(org_id)
    OR EXISTS (
      SELECT 1
      FROM public.users cu
      WHERE cu.id = caller
        AND public.normalized_app_role(cu.role::text) = 'committee'
        AND (
          cu.organization_id = org_id
          OR EXISTS (
            SELECT 1
            FROM public.organization_members om
            WHERE om.user_id = cu.id
              AND om.organization_id = org_id
              AND om.status = 'active'
              AND om.member_role = 'committee'
          )
        )
    );

  IF NOT caller_can_admin_dest THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  SELECT u.role::text
    INTO raw_role
  FROM public.users u
  WHERE u.id = p_resident_user_id;

  IF raw_role IS NULL THEN
    RAISE EXCEPTION 'User not found';
  END IF;

  target_role := public.normalized_app_role(raw_role);

  IF target_role IN ('admin', 'technical_support') THEN
    RAISE EXCEPTION 'Global accounts cannot be assigned here';
  END IF;

  -- The target must already be in the caller's scope, or be waiting on a
  -- pending join request for this destination that the caller may approve
  -- (the review_watch_join rule). Never grab an active user of another
  -- watch who is outside caller scope.
  in_scope := public.resident_in_caller_scope(p_resident_user_id);

  has_pending_request := EXISTS (
    SELECT 1
    FROM public.organization_members om
    WHERE om.user_id = p_resident_user_id
      AND om.organization_id = org_id
      AND om.status = 'pending'
      AND om.member_role IN ('resident', 'patroller')
  );

  has_active_other_watch := EXISTS (
    SELECT 1
    FROM public.organization_members om
    JOIN public.organizations o ON o.id = om.organization_id
    WHERE om.user_id = p_resident_user_id
      AND om.organization_id IS DISTINCT FROM org_id
      AND om.status = 'active'
      AND o.type = 'nw_group'
  );

  IF NOT in_scope AND NOT has_pending_request THEN
    RAISE EXCEPTION 'forbidden: resident is outside your neighborhood';
  END IF;

  IF NOT in_scope AND has_pending_request THEN
    IF NOT (
      is_global
      OR public.can_review_organization_requests()
      OR public.is_org_nw_admin(org_id)
    ) THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    -- Mirror review_watch_join: a join request is not an approval to pull
    -- someone who already belongs to another watch (platform/global only).
    IF has_active_other_watch AND NOT is_global THEN
      RAISE EXCEPTION 'resident has already joined another watch';
    END IF;
  END IF;

  -- Safe destination role. Never copy nw_admin/committee/security_admin
  -- from users.role: a new membership is patroller/resident only. A
  -- privileged role already held IN the destination org is preserved --
  -- that is not a new grant, and admin_set_user_role owns role changes.
  SELECT om.member_role
    INTO existing_dest_role
  FROM public.organization_members om
  WHERE om.organization_id = org_id
    AND om.user_id = p_resident_user_id;

  member_role_out := CASE
    WHEN existing_dest_role IN ('nw_admin', 'committee', 'security_admin')
      THEN existing_dest_role
    WHEN target_role IN ('patroller', 'volunteer', 'investigator')
      THEN 'patroller'
    ELSE 'resident'
  END;

  -- Leave other watches on a move, but never strip another watch's
  -- nw_admin membership here.
  DELETE FROM public.organization_members om
  USING public.organizations o
  WHERE om.user_id = p_resident_user_id
    AND om.organization_id = o.id
    AND o.type = 'nw_group'
    AND om.organization_id IS DISTINCT FROM org_id
    AND om.member_role IS DISTINCT FROM 'nw_admin';

  INSERT INTO public.organization_members (
    organization_id,
    user_id,
    member_role,
    status
  )
  VALUES (org_id, p_resident_user_id, member_role_out, 'active')
  ON CONFLICT (organization_id, user_id) DO UPDATE
    SET status = 'active',
        member_role = EXCLUDED.member_role;

  UPDATE public.users
  SET
    organization_id = org_id,
    active_organization_id = org_id,
    home_suburb_id = COALESCE(suburb_id, home_suburb_id)
  WHERE id = p_resident_user_id;

  INSERT INTO public.resident_profiles (user_id, updated_at)
  VALUES (p_resident_user_id, now())
  ON CONFLICT (user_id) DO UPDATE
    SET updated_at = now();

  RETURN jsonb_build_object(
    'ok', true,
    'organization_id', org_id,
    'organization_name', org_name,
    'home_suburb_id', suburb_id,
    'member_role', member_role_out
  );
END;
$$;

REVOKE ALL ON FUNCTION public.assign_resident_to_neighborhood(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_resident_to_neighborhood(uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.assign_resident_to_neighborhood(uuid, uuid) IS
  'Security Batch 2 (F18): only platform/global staff or the destination watch''s nw_admin/committee may assign a resident, and only in-scope residents or approved pending join requests. Never grants nw_admin/committee from users.role and never strips another watch''s nw_admin membership.';

NOTIFY pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Final check
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  fn record;
  body text;
BEGIN
  SELECT p.oid, p.prosecdef, p.prosrc, p.proacl
    INTO fn
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.oid = 'public.assign_resident_to_neighborhood(uuid,uuid)'::regprocedure;

  IF fn.oid IS NULL THEN
    problems := problems || 'public.assign_resident_to_neighborhood(uuid,uuid) is missing'::text;
  ELSE
    body := coalesce(fn.prosrc, '');
    IF NOT fn.prosecdef THEN
      problems := problems || 'assign_resident_to_neighborhood is not SECURITY DEFINER'::text;
    END IF;
    IF position('resident_in_caller_scope' IN body) = 0 THEN
      problems := problems || 'assign_resident_to_neighborhood does not check resident_in_caller_scope'::text;
    END IF;
    IF position('is_org_nw_admin' IN body) = 0 THEN
      problems := problems || 'assign_resident_to_neighborhood does not check destination nw_admin'::text;
    END IF;
    IF NOT has_function_privilege('authenticated', 'public.assign_resident_to_neighborhood(uuid,uuid)', 'EXECUTE') THEN
      problems := problems || 'authenticated cannot execute assign_resident_to_neighborhood'::text;
    END IF;
    IF has_function_privilege('anon', 'public.assign_resident_to_neighborhood(uuid,uuid)', 'EXECUTE') THEN
      problems := problems || 'anon can execute assign_resident_to_neighborhood'::text;
    END IF;
    IF EXISTS (
      SELECT 1 FROM aclexplode(fn.proacl)
      WHERE grantee = 0 AND privilege_type = 'EXECUTE'
    ) THEN
      problems := problems || 'PUBLIC can execute assign_resident_to_neighborhood'::text;
    END IF;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'Security batch 2 (assign_resident_to_neighborhood): check failed: %',
      array_to_string(problems, '; ');
  END IF;
  RAISE NOTICE 'OK: security_batch_2_assign_resident verified';
END
$verify$;

-- Security Batch 3: verification RPC + RPC grant hardening (F03, F01, F44, F48, F69, F70, F71)
--
-- Additive and idempotent; safe to run twice. Closes:
--   F03  public.mark_resident_verified(uuid, text) was callable by any signed-in
--        user after 20260820080000_advisor_rpc_harden re-granted every SECURITY
--        DEFINER function not on its internal list. It was created service_role
--        only (20260815041000) and is only invoked by the DEFINER wrappers
--        verify_resident_as_staff / vouch_for_resident. No platform/web or edge
--        function calls it directly. Revoked back to service_role only.
--   F01  Self-promotion to patroller: clear public.users.signup_track via a
--        direct client UPDATE, edit auth metadata, re-run
--        apply_my_signup_profile(). The G5 guard (20261022001000, latest body
--        20261123020000) did not cover signup_track. Now:
--          * trg_users_privilege_guard rejects any change/clear of a set
--            signup_track from authenticated/anon writes (global/platform
--            staff and service_role/postgres are unaffected), and
--          * apply_my_signup_profile() and the apply_signup_profile_for_user()
--            wrapper (latest body 20261126040000, incl. the sign-up admin gate
--            and SA-places city step) return cleanly with
--            reason='already_applied' when signup_track is already set, and
--            apply_my_signup_profile() also when an organisation membership
--            already exists.
--        First-time sign-up is unchanged: users.signup_track is NULL/empty
--        until the INSERT trigger / first apply_my_signup_profile() call sets
--        it, and the clean already_applied return is not an RPC error, so
--        AuthProvider's profile load proceeds as before.
--   F44  public.resolve_patrol_organization_id(uuid, text, text): no
--        platform/web or edge-function caller; only SECURITY DEFINER patrol
--        RPCs/triggers (end_patrol and friends) call it. Revoked to
--        service_role only (DEFINER callers run as the owner and keep
--        working; direct client calls that mapped any user to a watch no
--        longer resolve).
--   F48  public.resident_watch_area_id(uuid): no platform/web or edge-function
--        caller; only internal DEFINER RPCs (security-membership lists /
--        metrics) call it. Revoked to service_role only, body unchanged so
--        those DEFINER callers keep working.
--   F69  public.security_company_staff_ids(uuid): created service_role only
--        (20260818020000), re-opened by advisor_rpc_harden; only the DEFINER
--        membership-event trigger calls it. Revoked to service_role only.
--   F70  public.patroller_request_staff_ids(uuid): no platform/web or
--        edge-function caller; only the DEFINER request_patroller_role()
--        calls it to notify staff. Revoked to service_role only.
--   F71  Advisor bulk-grant audit: scanned every pre-20260820080000 migration
--        for SECURITY DEFINER functions restricted to service_role at
--        creation. Exactly two were re-opened by advisor_rpc_harden because
--        they were missing from its internal list: mark_resident_verified
--        (F03) and security_company_staff_ids (F69), both fixed above. The
--        other service-only helpers (apply_security_company_signup,
--        notify_app_user, security_membership_log_event,
--        apply_signup_profile_for_user(_core)) were on the internal list and
--        stayed locked; their revokes are re-asserted below defensively.
--
-- No historical migration is edited. No data rows are changed.

-- ---------------------------------------------------------------------------
-- Pre-check: refuse to run (changing nothing) if a prerequisite is missing
-- ---------------------------------------------------------------------------
DO $pre$
DECLARE
  missing text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('public.mark_resident_verified(uuid,text)'),
      ('public.resolve_patrol_organization_id(uuid,text,text)'),
      ('public.resident_watch_area_id(uuid)'),
      ('public.security_company_staff_ids(uuid)'),
      ('public.patroller_request_staff_ids(uuid)'),
      ('public.apply_my_signup_profile()'),
      ('public.apply_signup_profile_for_user(uuid)'),
      ('public.trg_users_privilege_guard()')
    ) AS t(sig)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN
      missing := missing || (r.sig || ' function');
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM (VALUES
      ('users', 'signup_track'), ('users', 'role'), ('users', 'platform_role'),
      ('users', 'verified'), ('users', 'verification_method'),
      ('users', 'verified_by_user_id'), ('users', 'organization_id'),
      ('users', 'active_organization_id'), ('users', 'status'),
      ('organization_members', 'user_id')
    ) AS t(tbl, col)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = r.tbl AND c.column_name = r.col
    ) THEN
      missing := missing || (r.tbl || '.' || r.col);
    END IF;
  END LOOP;

  IF to_regclass('public.users') IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgname = 'aaa_users_privilege_guard'
      AND t.tgrelid = to_regclass('public.users')
      AND NOT t.tgisinternal
  ) THEN
    missing := missing || 'aaa_users_privilege_guard trigger on public.users';
  END IF;

  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Security Batch 3: not applied, missing %. Nothing was changed.',
      array_to_string(missing, ', ');
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- F03 / F44 / F48 / F69 / F70 (+ F71 defensive re-asserts): service_role only
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.mark_resident_verified(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_resident_verified(uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.resolve_patrol_organization_id(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_patrol_organization_id(uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.resident_watch_area_id(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resident_watch_area_id(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.security_company_staff_ids(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.security_company_staff_ids(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.patroller_request_staff_ids(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patroller_request_staff_ids(uuid) TO service_role;

-- F71: service-only helpers that advisor_rpc_harden already kept locked via
-- its internal list; re-assert so a later bulk grant cannot silently reopen.
DO $f71$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('public.apply_security_company_signup(uuid,jsonb,text)'),
      ('public.notify_app_user(uuid,text,text,text,text)'),
      ('public.security_membership_log_event(uuid,uuid,uuid,uuid,text,text)'),
      ('public.apply_signup_profile_for_user_core(uuid)')
    ) AS t(sig)
  LOOP
    IF to_regprocedure(r.sig) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    END IF;
  END LOOP;
END
$f71$;

-- ---------------------------------------------------------------------------
-- F01a: G5 privilege guard — signup_track immutable once set
-- (latest body from 20261123020000_retire_city_admin.sql, plus the F01 check)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_users_privilege_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  is_global boolean;
  new_role text := replace(lower(trim(coalesce(NEW.role::text, ''))), '-', '_');
BEGIN
  -- Only police direct client writes. See the file header.
  -- anon has no users-update path in the app. Reject it before any helper call:
  -- PL/pgSQL may evaluate a function inside AND even when an earlier term is false,
  -- and anon cannot execute those helpers.
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF current_user = 'anon' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  is_global := public.is_global_app_staff();
  IF NOT is_global THEN
    is_global := public.is_platform_staff();
  END IF;

  -- F01: signup_track is immutable once set for non-privileged client writes.
  -- Clearing it and re-running sign-up from edited auth metadata must not
  -- re-promote the account (e.g. to patroller). service_role / postgres
  -- writes never reach here (early return above); global/platform staff pass.
  IF NOT is_global
     AND OLD.signup_track IS NOT NULL
     AND btrim(OLD.signup_track) <> ''
     AND NEW.signup_track IS DISTINCT FROM OLD.signup_track THEN
    RAISE EXCEPTION 'signup_track cannot be changed once set';
  END IF;

  -- 1) Self-edits can never touch privileged columns.
  --    users.status is the account status column from 20260815010000.
  --    patroller_request_status is not a users column (resident_profiles).
  IF NEW.id = auth.uid() AND NOT is_global AND (
       NEW.role IS DISTINCT FROM OLD.role
    OR NEW.platform_role IS DISTINCT FROM OLD.platform_role
    OR NEW.verified IS DISTINCT FROM OLD.verified
    OR NEW.verification_method IS DISTINCT FROM OLD.verification_method
    OR NEW.verified_by_user_id IS DISTINCT FROM OLD.verified_by_user_id
    OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION 'you cannot change your own role, verification, account status or neighbourhood here';
  END IF;

  -- active_organization_id self-change is allowed only to an org the user belongs to.
  -- Clearing it (NULL) is allowed. Global / platform staff are not limited here;
  -- the app switch goes through set_active_organization and never reaches this branch.
  -- The helper call is in its own IF. PL/pgSQL can evaluate a function that sits
  -- in the same AND list even when an earlier comparison is false, which would
  -- run this check on every profile save.
  IF NEW.id = auth.uid()
     AND NEW.active_organization_id IS DISTINCT FROM OLD.active_organization_id
     AND NEW.active_organization_id IS NOT NULL
     AND NOT is_global THEN
    IF NOT public.users_guard_self_in_org(NEW.active_organization_id) THEN
      RAISE EXCEPTION 'not a member of that neighbourhood';
    END IF;
  END IF;

  -- 2) Editing someone else: global/platform staff, or NW admin/committee
  --    of an org the caller already belongs to.
  IF NEW.id <> auth.uid() AND NOT is_global THEN
    -- A real other neighbourhood must not be distinguishable from a missing row.
    IF OLD.organization_id IS NOT NULL THEN
      IF OLD.organization_id NOT IN (SELECT public.current_org_ids()) THEN
        RAISE EXCEPTION 'not found';
      END IF;
    END IF;

    -- NULL organization_id is unassigned, not another org. Still staff-only,
    -- so a resident cannot edit that row (NULL would skip a bare IN check).
    IF NOT public.is_area_broadcast_staff() THEN
      RAISE EXCEPTION 'forbidden';
    END IF;

    -- Local staff can never mint global/platform roles or move users across orgs.
    -- GLOBAL_APP_ROLES in roleMatrix.js are admin and technical_support.
    -- security_admin is a partner role, also not a local assignment.
    IF new_role IN ('admin', 'technical_support', 'security_admin')
       OR NEW.platform_role IS DISTINCT FROM OLD.platform_role
       OR NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
      RAISE EXCEPTION 'only platform staff can make that change';
    END IF;

    -- Committee may not promote to nw_admin (D1).
    IF new_role = 'nw_admin' THEN
      IF NOT public.is_org_nw_admin(OLD.organization_id) THEN
        RAISE EXCEPTION 'only an NW admin can appoint another NW admin';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.trg_users_privilege_guard() IS
  'BEFORE UPDATE guard for direct client writes to public.users. SECURITY INVOKER so current_user is the statement role. Security Batch 3 (F01): signup_track is immutable once set for non-privileged client writes.';

REVOKE ALL ON FUNCTION public.trg_users_privilege_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trg_users_privilege_guard() TO service_role;

DROP TRIGGER IF EXISTS aaa_users_privilege_guard ON public.users;
CREATE TRIGGER aaa_users_privilege_guard
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_users_privilege_guard();

-- ---------------------------------------------------------------------------
-- F01b: sign-up wrappers return cleanly once a track/membership exists
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_my_signup_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  existing_role text;
  existing_track text;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'not_authenticated');
  END IF;

  SELECT lower(trim(coalesce(role::text, ''))), signup_track
    INTO existing_role, existing_track
  FROM public.users
  WHERE id = auth.uid();

  -- F01: a recorded signup_track means sign-up already ran. Return cleanly
  -- (no error, so AuthProvider proceeds to load the profile) and never
  -- re-promote from client-editable auth metadata.
  IF existing_track IS NOT NULL AND btrim(existing_track) <> '' THEN
    RETURN jsonb_build_object(
      'applied', false,
      'reason', 'already_applied',
      'signup_track', existing_track,
      'role', existing_role
    );
  END IF;

  IF existing_role IN (
    'admin',
    'technical_support',
    'committee',
    'investigator',
    'nw_admin',
    'security_admin'
  ) THEN
    UPDATE public.users
    SET signup_track = coalesce(nullif(btrim(coalesce(signup_track, '')), ''), 'invite')
    WHERE id = auth.uid()
      AND (signup_track IS NULL OR btrim(signup_track) = '');
    RETURN jsonb_build_object(
      'applied', false,
      'reason', 'privileged_role_preserved',
      'role', existing_role
    );
  END IF;

  -- F01: an existing organisation membership also means sign-up (or an
  -- admin/roster assignment) already happened; do not re-promote.
  IF EXISTS (
    SELECT 1 FROM public.organization_members om
    WHERE om.user_id = auth.uid()
  ) THEN
    RETURN jsonb_build_object(
      'applied', false,
      'reason', 'already_applied',
      'role', existing_role
    );
  END IF;

  RETURN public.apply_signup_profile_for_user(auth.uid());
END;
$$;

REVOKE ALL ON FUNCTION public.apply_my_signup_profile() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_my_signup_profile() TO authenticated, service_role;
COMMENT ON FUNCTION public.apply_my_signup_profile() IS
  'Applies the signed-in user''s sign-up profile once. Security Batch 3 (F01): returns already_applied cleanly when signup_track is already set or an organisation membership exists, instead of re-promoting from auth metadata.';

CREATE OR REPLACE FUNCTION public.apply_signup_profile_for_user(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  result jsonb;
  v_track text;
  v_role text;
  v_org uuid;
  v_city uuid;
BEGIN
  -- F01: already-applied sign-ups return cleanly; never re-promote from
  -- client-editable auth metadata once a track has been recorded.
  IF p_user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = p_user_id
      AND u.signup_track IS NOT NULL
      AND btrim(u.signup_track) <> ''
  ) THEN
    RETURN jsonb_build_object(
      'applied', false,
      'reason', 'already_applied',
      'signup_track', (SELECT u.signup_track FROM public.users u WHERE u.id = p_user_id)
    );
  END IF;

  result := public.apply_signup_profile_for_user_core(p_user_id);

  -- Next-of-kin relationship (20260818063000), only where that feature exists.
  IF to_regprocedure('public.normalize_emergency_contact_relationship(text)') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'users'
         AND column_name = 'emergency_contact_relationship'
     ) THEN
    EXECUTE $q$
      UPDATE public.users u
      SET emergency_contact_relationship = CASE
        WHEN u.emergency_contact_relationship IS NULL
          OR btrim(u.emergency_contact_relationship) = '' THEN x.rel
        ELSE u.emergency_contact_relationship
      END
      FROM (
        SELECT public.normalize_emergency_contact_relationship(
          au.raw_user_meta_data->>'emergency_contact_relationship'
        ) AS rel
        FROM auth.users au
        WHERE au.id = $1
      ) x
      WHERE u.id = $1 AND x.rel IS NOT NULL
    $q$ USING p_user_id;
  END IF;

  -- Signup admin gate
  v_track := coalesce(result->>'signup_track', '');
  IF coalesce(result->>'applied', '') = 'true'
     AND v_track IN ('neighborhood_watch', 'security_company') THEN
    v_role := CASE WHEN v_track = 'security_company' THEN 'security_admin' ELSE 'nw_admin' END;
    BEGIN
      v_org := nullif(result->>'organization_id', '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      v_org := NULL;
    END;

    IF v_org IS NOT NULL THEN
      UPDATE public.organization_members
      SET status = 'pending'
      WHERE organization_id = v_org
        AND user_id = p_user_id
        AND member_role = v_role
        AND status = 'active';

      -- A brand-new org (nobody else active in it) waits for review.
      UPDATE public.organizations o
      SET settings_json = coalesce(o.settings_json, '{}'::jsonb) || jsonb_build_object(
        'review_state', 'requested',
        'requested_by', p_user_id,
        'requested_at', now(),
        'requested_role', v_role
      )
      WHERE o.id = v_org
        AND o.status = 'pending'
        AND coalesce(o.settings_json->>'review_state', '') = ''
        AND NOT EXISTS (
          SELECT 1 FROM public.organization_members om
          WHERE om.organization_id = o.id
            AND om.status = 'active'
            AND om.user_id <> p_user_id
        );
    END IF;

    UPDATE public.users
    SET
      role = 'resident',
      organization_id = CASE WHEN organization_id = v_org THEN NULL ELSE organization_id END,
      active_organization_id = CASE WHEN active_organization_id = v_org THEN NULL ELSE active_organization_id END
    WHERE id = p_user_id
      AND public.signup_admin_role_key(role::text) = v_role;

    result := result || jsonb_build_object(
      'role', 'resident',
      'admin_request', CASE WHEN v_org IS NULL THEN 'none' ELSE 'pending' END,
      'requested_role', v_role
    );
  END IF;

  -- SA places P6: the city picked at sign-up (saved on the account; a brand-new request moves there).
  v_city := public.places_apply_signup_city(p_user_id, v_org);
  IF v_city IS NOT NULL THEN
    result := result || jsonb_build_object('home_city_id', v_city);
  END IF;

  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_signup_profile_for_user(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_signup_profile_for_user(uuid) TO service_role;
COMMENT ON FUNCTION public.apply_signup_profile_for_user(uuid) IS
  'Applies sign-up details. Watch and security-company sign-ups become admin requests (resident until approved). SA places P6: the city picked at sign-up is saved and used for the request. Security Batch 3 (F01): returns already_applied cleanly when signup_track is already set.';

-- ---------------------------------------------------------------------------
-- Closing verification
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('public.mark_resident_verified(uuid,text)'),
      ('public.resolve_patrol_organization_id(uuid,text,text)'),
      ('public.resident_watch_area_id(uuid)'),
      ('public.security_company_staff_ids(uuid)'),
      ('public.patroller_request_staff_ids(uuid)'),
      ('public.apply_security_company_signup(uuid,jsonb,text)'),
      ('public.notify_app_user(uuid,text,text,text,text)'),
      ('public.security_membership_log_event(uuid,uuid,uuid,uuid,text,text)')
    ) AS t(sig)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN
      problems := problems || (r.sig || ' is missing');
    ELSE
      IF has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
        problems := problems || ('authenticated can run ' || r.sig);
      END IF;
      IF has_function_privilege('anon', r.sig, 'EXECUTE') THEN
        problems := problems || ('anon can run ' || r.sig);
      END IF;
      IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN aclexplode(p.proacl) a ON TRUE
        WHERE p.oid = to_regprocedure(r.sig)
          AND a.grantee = 0
          AND a.privilege_type = 'EXECUTE'
      ) THEN
        problems := problems || ('PUBLIC can run ' || r.sig);
      END IF;
      IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
        problems := problems || ('service_role cannot run ' || r.sig);
      END IF;
    END IF;
  END LOOP;

  IF to_regprocedure('public.trg_users_privilege_guard()') IS NULL
     OR position('OLD.signup_track' IN
          (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.trg_users_privilege_guard()'))) = 0 THEN
    problems := problems || 'trg_users_privilege_guard does not guard signup_track';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgname = 'aaa_users_privilege_guard'
      AND t.tgrelid = to_regclass('public.users')
      AND NOT t.tgisinternal
  ) THEN
    problems := problems || 'aaa_users_privilege_guard trigger is missing';
  END IF;

  IF to_regprocedure('public.apply_my_signup_profile()') IS NULL
     OR position('already_applied' IN
          (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.apply_my_signup_profile()'))) = 0 THEN
    problems := problems || 'apply_my_signup_profile does not short-circuit already-applied sign-ups';
  END IF;

  IF to_regprocedure('public.apply_signup_profile_for_user(uuid)') IS NULL
     OR position('already_applied' IN
          (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.apply_signup_profile_for_user(uuid)'))) = 0 THEN
    problems := problems || 'apply_signup_profile_for_user does not short-circuit already-applied sign-ups';
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'Security Batch 3: check failed: %', array_to_string(problems, '; ');
  END IF;
  RAISE NOTICE 'OK: security_batch_3_verification_and_rpc_grants verified';
END
$verify$;

NOTIFY pgrst, 'reload schema';

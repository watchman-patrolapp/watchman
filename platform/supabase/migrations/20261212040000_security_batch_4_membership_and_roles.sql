-- Security Batch 4: membership status and role hierarchy (F34, F47, F49, F42, F63).
--
--   F34 (High) Suspended/pending members kept full org access.
--     set_org_member_status now clears (or re-points) users.organization_id /
--     active_organization_id on suspend/pending, and current_org_ids(),
--     user_in_org() and is_org_nw_admin() no longer let the legacy
--     users.organization_id fallback override a non-active membership row.
--     The legacy fallback still applies when the user has NO
--     organization_members row for that org at all, so brand-new sign-ups
--     (which always insert an active membership row before any review gate
--     flips them to pending and clears the users org fields) and pre-membership
--     legacy users keep working.
--   F47 (Medium) Org staff could force any user into their watch.
--     invite_org_member refuses a user who already has an active nw_group
--     membership in another watch (unless platform/global staff), and staff
--     can no longer activate a pending row that staff inserted as an invite
--     (invited_by_user_id set, not the target) without the target accepting.
--     Resident-initiated join requests (invited_by_user_id IS NULL, e.g.
--     merge_suburb_request / request_suburb_or_watch / review_watch_join)
--     are unaffected.
--   F49 (Medium) Committee could demote an nw_admin via admin_set_user_role.
--     Demoting an nw_admin now mirrors appointing one: only an nw_admin of
--     that org, or platform/global staff.
--   F42 (Medium) promote_org_requesters could mint cross-watch nw_admins.
--     Promotion now skips a requester who already has an active nw_group
--     membership in a different watch, and on promotion pins
--     users.organization_id / active_organization_id to p_org_id instead of
--     coalesce(...). Combined with the tightened is_org_nw_admin, approving
--     org A can never make someone nw_admin of org B.
--   F63 (Low) Committee could mint an nw_admin membership via invites.
--     member_role = 'nw_admin' in invite_org_member, the invite insert
--     policy, the status update policy and set_org_member_status activation
--     now require is_org_nw_admin(p_org) or platform/global staff.
--
-- platform/web has no callers of invite_org_member / set_org_member_status
-- (grep-verified); member management there goes through other RPCs, so these
-- tightenings do not change app behaviour. Additive and idempotent; safe to
-- run twice. Nothing changes unless the pre-check passes.

-- ---------------------------------------------------------------------------
-- Pre-check: list everything missing at once; change nothing if any is missing
-- ---------------------------------------------------------------------------
DO $pre$
DECLARE
  missing text[] := ARRAY[]::text[];
  r record;
  found text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('public', 'users', 'id'), ('public', 'users', 'role'), ('public', 'users', 'platform_role'),
      ('public', 'users', 'organization_id'), ('public', 'users', 'active_organization_id'),
      ('public', 'organizations', 'id'), ('public', 'organizations', 'type'), ('public', 'organizations', 'status'),
      ('public', 'organization_members', 'organization_id'), ('public', 'organization_members', 'user_id'),
      ('public', 'organization_members', 'member_role'), ('public', 'organization_members', 'status'),
      ('public', 'organization_members', 'invited_by_user_id'), ('public', 'organization_members', 'joined_at')
    ) AS t(s, tbl, col)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = r.s AND c.table_name = r.tbl AND c.column_name = r.col
    ) THEN
      missing := missing || format('%s.%s.%s', r.s, r.tbl, r.col);
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM (VALUES
      ('public.current_org_ids()'),
      ('public.is_org_nw_admin(uuid)'),
      ('public.user_in_org(uuid,uuid)'),
      ('public.invite_org_member(uuid,uuid,text)'),
      ('public.set_org_member_status(uuid,uuid,text)'),
      ('public.admin_set_user_role(uuid,text)'),
      ('public.promote_org_requesters(uuid,uuid)'),
      ('public.is_global_app_staff()'),
      ('public.is_platform_staff()'),
      ('public.is_area_broadcast_staff()'),
      ('public.org_access_blocked(uuid)'),
      ('public.signup_admin_role_key(text)'),
      ('public.working_organization_id()'),
      ('public.is_staff_role(text)')
    ) AS t(sig)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN
      SELECT string_agg(format('%s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)), ', ')
        INTO found
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = split_part(replace(r.sig, 'public.', ''), '(', 1);
      missing := missing || (replace(r.sig, 'public.', '') || ' function'
        || CASE WHEN found IS NULL THEN '' ELSE format(' (found %s instead)', found) END);
    END IF;
  END LOOP;

  FOREACH r.sig IN ARRAY ARRAY[
    'org_members_org_invite_insert', 'org_members_org_status_update'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'organization_members' AND policyname = r.sig
    ) THEN
      missing := missing || ('policy ' || r.sig);
    END IF;
  END LOOP;

  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Security Batch 4: not applied, missing %. Nothing was changed.',
      array_to_string(missing, ', ');
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- F34: org access helpers.
--
-- Rule for every legacy users.organization_id fallback below: it applies
-- only when the user has NO organization_members row for that org. A row in
-- any non-active status (suspended / pending / removed) blocks the fallback,
-- and an active row grants access through the membership branch itself.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT w.id
  FROM (SELECT public.working_organization_id() AS id) w
  WHERE w.id IS NOT NULL
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR NOT public.org_access_blocked(w.id)
    )
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR NOT EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.user_id = auth.uid()
          AND om.organization_id = w.id
          AND om.status <> 'active'
      )
    )
  UNION
  SELECT om.organization_id
  FROM public.organization_members om
  WHERE om.user_id = auth.uid()
    AND om.status = 'active'
    AND NOT public.is_global_app_staff()
    AND NOT public.org_access_blocked(om.organization_id)
  UNION
  SELECT u.organization_id
  FROM public.users u
  WHERE u.id = auth.uid()
    AND u.organization_id IS NOT NULL
    AND NOT public.is_global_app_staff()
    AND NOT public.org_access_blocked(u.organization_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.organization_members om
      WHERE om.user_id = u.id
        AND om.organization_id = u.organization_id
    )
$$;
REVOKE ALL ON FUNCTION public.current_org_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_org_ids() TO authenticated, service_role;
COMMENT ON FUNCTION public.current_org_ids() IS
  'Orgs the signed-in user works in. Skips blocked orgs and orgs where the membership row is not active (legacy users.organization_id fallback applies only with no membership row). Security Batch 4.';

CREATE OR REPLACE FUNCTION public.user_in_org(p_user_id uuid, p_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_members om
    WHERE om.user_id = p_user_id AND om.organization_id = p_org_id AND om.status = 'active'
  )
  OR EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = p_user_id
      AND u.organization_id = p_org_id
      AND NOT EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.user_id = u.id AND om.organization_id = u.organization_id
      )
  );
$$;
REVOKE ALL ON FUNCTION public.user_in_org(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_in_org(uuid, uuid) TO service_role;
COMMENT ON FUNCTION public.user_in_org(uuid, uuid) IS
  'Internal: active membership, or legacy users.organization_id with no membership row for that org. A non-active membership row never grants access. Security Batch 4.';

CREATE OR REPLACE FUNCTION public.is_org_nw_admin(p_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p_org_id IS NOT NULL
    AND NOT public.org_access_blocked(p_org_id)
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1 FROM public.users cu
        WHERE cu.id = auth.uid()
          AND replace(lower(trim(cu.role::text)), '-', '_') = 'nw_admin'
          AND (
            -- Legacy: users.role + users.organization_id, only with no
            -- membership row for this org at all.
            (
              cu.organization_id = p_org_id
              AND NOT EXISTS (
                SELECT 1 FROM public.organization_members om
                WHERE om.user_id = cu.id AND om.organization_id = p_org_id
              )
            )
            OR EXISTS (
              SELECT 1 FROM public.organization_members om
              WHERE om.user_id = cu.id AND om.organization_id = p_org_id
                AND om.status = 'active' AND om.member_role = 'nw_admin'
            )
          )
      )
    );
$$;
REVOKE ALL ON FUNCTION public.is_org_nw_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_org_nw_admin(uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.is_org_nw_admin(uuid) IS
  'True for platform/global staff, or an active nw_admin member of the org (legacy users fallback only when no membership row exists). Suspended/pending members never qualify. Security Batch 4.';

-- ---------------------------------------------------------------------------
-- F42: promote_org_requesters.
-- Skip requesters already active in a different nw_group watch; on promotion
-- pin both users org fields to p_org_id (no coalesce).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.promote_org_requesters(p_org_id uuid, p_user_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r record;
  n integer := 0;
BEGIN
  FOR r IN
    SELECT om.user_id, om.member_role
    FROM public.organization_members om
    WHERE om.organization_id = p_org_id
      AND om.status = 'pending'
      AND om.member_role IN ('nw_admin', 'security_admin')
      AND (p_user_id IS NULL OR om.user_id = p_user_id)
  LOOP
    -- F42: already an active member of a DIFFERENT watch: leave the request
    -- pending here; approving this org must not mint cross-watch admins.
    IF EXISTS (
      SELECT 1
      FROM public.organization_members om2
      JOIN public.organizations o2 ON o2.id = om2.organization_id
      WHERE om2.user_id = r.user_id
        AND om2.organization_id <> p_org_id
        AND om2.status = 'active'
        AND o2.type = 'nw_group'
    ) THEN
      CONTINUE;
    END IF;

    UPDATE public.organization_members
    SET status = 'active'
    WHERE organization_id = p_org_id AND user_id = r.user_id;

    UPDATE public.users
    SET
      role = CASE
        WHEN public.signup_admin_role_key(role::text) IN ('', 'resident', 'user') THEN r.member_role
        ELSE role
      END,
      organization_id = p_org_id,
      active_organization_id = p_org_id
    WHERE id = r.user_id;

    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;
REVOKE ALL ON FUNCTION public.promote_org_requesters(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_org_requesters(uuid, uuid) TO service_role;
COMMENT ON FUNCTION public.promote_org_requesters(uuid, uuid) IS
  'Promotes pending admin requesters of one org. Skips requesters already active in a different nw_group watch and pins users org fields to this org. Security Batch 4 (F42).';

-- ---------------------------------------------------------------------------
-- F47 + F63: invite_org_member.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invite_org_member(
  p_organization_id uuid,
  p_user_id uuid,
  p_member_role text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_is_platform boolean;
  caller_is_org_staff boolean;
  role_norm text := replace(lower(trim(coalesce(p_member_role, ''))), '-', '_');
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  caller_is_platform := public.is_platform_staff() OR public.is_global_app_staff();
  caller_is_org_staff := EXISTS (
    SELECT 1 FROM public.users cu
    WHERE cu.id = auth.uid()
      AND public.is_staff_role(cu.role::text)
  );

  IF NOT caller_is_platform THEN
    IF NOT caller_is_org_staff THEN
      RAISE EXCEPTION 'forbidden: org staff required';
    END IF;
    IF p_organization_id NOT IN (SELECT public.current_org_ids()) THEN
      RAISE EXCEPTION 'forbidden: organization out of scope';
    END IF;
    IF role_norm NOT IN ('resident', 'patroller', 'nw_admin', 'committee') THEN
      RAISE EXCEPTION 'forbidden: role not assignable by org staff';
    END IF;
    -- F47: never pull someone out of (or into a second) watch by invite.
    IF EXISTS (
      SELECT 1
      FROM public.organization_members om
      JOIN public.organizations o ON o.id = om.organization_id
      WHERE om.user_id = p_user_id
        AND om.organization_id <> p_organization_id
        AND om.status = 'active'
        AND o.type = 'nw_group'
    ) THEN
      RAISE EXCEPTION 'That person is already in another watch. Please ask support to move them.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- F63: only an nw_admin of this org (or platform/global staff) may mint
  -- an nw_admin membership. Committee/staff invites stay resident-level.
  IF role_norm = 'nw_admin'
     AND NOT caller_is_platform
     AND NOT public.is_org_nw_admin(p_organization_id) THEN
    RAISE EXCEPTION 'only an NW admin can appoint another NW admin';
  END IF;

  INSERT INTO public.organization_members (
    organization_id,
    user_id,
    member_role,
    status,
    invited_by_user_id
  )
  VALUES (
    p_organization_id,
    p_user_id,
    role_norm,
    'pending',
    auth.uid()
  )
  ON CONFLICT (organization_id, user_id)
  DO UPDATE SET
    member_role = EXCLUDED.member_role,
    status = 'pending',
    invited_by_user_id = auth.uid(),
    joined_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.invite_org_member(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.invite_org_member(uuid, uuid, text) TO authenticated;
COMMENT ON FUNCTION public.invite_org_member(uuid, uuid, text) IS
  'Staff invite into own org (pending). Refuses cross-watch invites and nw_admin invites by non-nw_admins. Security Batch 4 (F47, F63).';

-- ---------------------------------------------------------------------------
-- F34 + F47 + F63: set_org_member_status.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_org_member_status(
  p_organization_id uuid,
  p_user_id uuid,
  p_status text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_is_platform boolean;
  status_norm text := replace(lower(trim(coalesce(p_status, ''))), '-', '_');
  v_row record;
  v_fallback uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF status_norm NOT IN ('pending', 'active', 'suspended') THEN
    RAISE EXCEPTION 'invalid status';
  END IF;

  caller_is_platform := public.is_platform_staff() OR public.is_global_app_staff();
  IF NOT caller_is_platform THEN
    IF p_organization_id NOT IN (SELECT public.current_org_ids()) THEN
      RAISE EXCEPTION 'forbidden: organization out of scope';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND public.is_staff_role(cu.role::text)
    ) THEN
      RAISE EXCEPTION 'forbidden: org staff required';
    END IF;
  END IF;

  SELECT om.member_role, om.status, om.invited_by_user_id
    INTO v_row
  FROM public.organization_members om
  WHERE om.organization_id = p_organization_id
    AND om.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization member not found';
  END IF;

  IF status_norm = 'active' AND NOT caller_is_platform THEN
    -- F63: activating an nw_admin membership needs an nw_admin caller.
    IF v_row.member_role = 'nw_admin'
       AND NOT public.is_org_nw_admin(p_organization_id) THEN
      RAISE EXCEPTION 'only an NW admin can appoint another NW admin';
    END IF;
    -- F47: staff cannot activate their own invite; the target must accept.
    -- Resident-initiated requests have invited_by_user_id IS NULL (or equal
    -- to themselves) and stay reviewable by watch staff.
    IF v_row.invited_by_user_id IS NOT NULL
       AND v_row.invited_by_user_id <> p_user_id
       AND v_row.status = 'pending' THEN
      RAISE EXCEPTION 'That person has not accepted this invitation yet. They need to accept it before they can be activated.'
        USING ERRCODE = '22023';
    END IF;
    -- F47: never force-activate someone already active in another watch.
    IF EXISTS (
      SELECT 1
      FROM public.organization_members om
      JOIN public.organizations o ON o.id = om.organization_id
      WHERE om.user_id = p_user_id
        AND om.organization_id <> p_organization_id
        AND om.status = 'active'
        AND o.type = 'nw_group'
    ) THEN
      RAISE EXCEPTION 'That person is already in another watch. Please ask support to move them.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.organization_members om
  SET status = status_norm
  WHERE om.organization_id = p_organization_id
    AND om.user_id = p_user_id;

  -- F34: suspending (or returning to pending) must not leave the legacy
  -- users.organization_id fallback pointing at this org. Re-point to another
  -- active, non-blocked org when one exists, else NULL.
  IF status_norm <> 'active' THEN
    SELECT om.organization_id INTO v_fallback
    FROM public.organization_members om
    WHERE om.user_id = p_user_id
      AND om.organization_id <> p_organization_id
      AND om.status = 'active'
      AND NOT public.org_access_blocked(om.organization_id)
    ORDER BY om.joined_at
    LIMIT 1;

    UPDATE public.users u
    SET
      organization_id = CASE WHEN u.organization_id = p_organization_id THEN v_fallback ELSE u.organization_id END,
      active_organization_id = CASE WHEN u.active_organization_id = p_organization_id THEN v_fallback ELSE u.active_organization_id END
    WHERE u.id = p_user_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.set_org_member_status(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_org_member_status(uuid, uuid, text) TO authenticated;
COMMENT ON FUNCTION public.set_org_member_status(uuid, uuid, text) IS
  'Sets a member status in scope. Non-active statuses clear users org fields (F34); staff cannot activate unaccepted invites, cross-watch members, or nw_admin memberships (F47, F63).';

-- ---------------------------------------------------------------------------
-- F49: admin_set_user_role (latest body from 20261123020000, demotion rule added)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_set_user_role(p_user_id uuid, p_role text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller uuid := auth.uid();
  is_global boolean;
  new_role text := replace(lower(trim(coalesce(p_role, ''))), '-', '_');
  old_role text;
  saved_role text;
  target_org uuid;
  in_scope boolean;
  n int;
  member_role_out text;
BEGIN
  IF caller IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user is required';
  END IF;
  IF new_role NOT IN ('resident', 'volunteer', 'patroller', 'investigator',
                      'nw_admin', 'committee', 'security_admin',
                      'admin', 'technical_support') THEN
    RAISE EXCEPTION 'unknown role: %', p_role;
  END IF;

  is_global := public.is_global_app_staff() OR public.is_platform_staff();

  IF NOT is_global AND NOT public.is_area_broadcast_staff() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF p_user_id = caller THEN
    RAISE EXCEPTION 'you cannot change your own role here';
  END IF;

  SELECT replace(lower(trim(u.role::text)), '-', '_'), u.organization_id
    INTO old_role, target_org
  FROM public.users u
  WHERE u.id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found';
  END IF;

  -- Local staff: the target must be in one of the caller's neighbourhoods.
  -- Another neighbourhood must look the same as a missing user.
  IF NOT is_global THEN
    IF target_org IS NOT NULL THEN
      in_scope := target_org IN (SELECT public.current_org_ids());
    ELSE
      in_scope := EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.user_id = p_user_id AND om.status = 'active'
          AND om.organization_id IN (SELECT public.current_org_ids())
      );
    END IF;
    IF NOT coalesce(in_scope, false) THEN
      RAISE EXCEPTION 'not found';
    END IF;
  END IF;

  IF new_role IN ('admin', 'technical_support') THEN
    RAISE EXCEPTION 'main admin and technical support are global and cannot be assigned here';
  END IF;
  IF old_role IN ('admin', 'technical_support') AND NOT is_global THEN
    RAISE EXCEPTION 'only platform staff can make that change';
  END IF;
  IF new_role IN ('security_admin') AND NOT is_global THEN
    RAISE EXCEPTION 'only platform staff can make that change';
  END IF;
  IF new_role = 'nw_admin' AND NOT is_global
     AND NOT public.is_org_nw_admin(target_org) THEN
    RAISE EXCEPTION 'only an NW admin can appoint another NW admin';
  END IF;
  -- F49: demotion mirrors appointment. Committee (and other local staff who
  -- are not nw_admin of the target org) cannot demote an nw_admin.
  IF old_role = 'nw_admin' AND new_role <> 'nw_admin' AND NOT is_global
     AND NOT public.is_org_nw_admin(target_org) THEN
    RAISE EXCEPTION 'only an NW admin can demote another NW admin';
  END IF;

  IF old_role IS NOT NULL AND old_role IS NOT DISTINCT FROM new_role THEN
    RETURN jsonb_build_object('id', p_user_id, 'role', new_role,
      'previous_role', old_role, 'organization_id', target_org, 'changed', false);
  END IF;

  EXECUTE 'UPDATE public.users SET role = $1 WHERE id = $2' USING new_role, p_user_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN
    RAISE EXCEPTION 'role not saved (0 rows updated)';
  END IF;

  SELECT replace(lower(trim(u.role::text)), '-', '_') INTO saved_role
  FROM public.users u WHERE u.id = p_user_id;
  IF saved_role IS DISTINCT FROM new_role THEN
    RAISE EXCEPTION 'role not saved (a trigger kept %)', saved_role;
  END IF;

  -- Same mapping as assign_resident_to_neighborhood.
  member_role_out := CASE new_role
    WHEN 'nw_admin' THEN 'nw_admin'
    WHEN 'committee' THEN 'committee'
    WHEN 'security_admin' THEN 'security_admin'
    WHEN 'patroller' THEN 'patroller'
    WHEN 'volunteer' THEN 'patroller'
    WHEN 'investigator' THEN 'patroller'
    ELSE 'resident'
  END;

  UPDATE public.organization_members om
  SET member_role = member_role_out
  FROM public.organizations o
  WHERE om.user_id = p_user_id
    AND om.organization_id = o.id
    AND o.type = 'nw_group'
    AND om.member_role IS DISTINCT FROM member_role_out;

  RETURN jsonb_build_object('id', p_user_id, 'role', new_role,
    'previous_role', old_role, 'organization_id', target_org,
    'member_role', member_role_out, 'changed', true);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_user_role(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_user_role(uuid, text) TO authenticated, service_role;
COMMENT ON FUNCTION public.admin_set_user_role(uuid, text) IS
  'Local role changes: appointing or demoting an nw_admin requires an nw_admin of that org or platform/global staff. Security Batch 4 (F49).';

-- ---------------------------------------------------------------------------
-- F63 + F47: direct-write policies on organization_members.
-- (Latest definitions from 20260815021000_security_batch, plus Batch 4 rules;
-- platform staff keep their separate org_members_platform_write policy.)
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS org_members_org_invite_insert ON public.organization_members;
CREATE POLICY org_members_org_invite_insert ON public.organization_members
  FOR INSERT TO authenticated
  WITH CHECK (
    NOT public.is_platform_staff()
    AND organization_id IN (SELECT public.current_org_ids())
    AND EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND public.is_staff_role(cu.role::text)
    )
    AND status = 'pending'
    AND member_role IN ('resident', 'patroller', 'nw_admin', 'committee')
    -- F63: nw_admin invites only from an nw_admin of this org (or global staff,
    -- for whom is_org_nw_admin is true).
    AND (member_role IS DISTINCT FROM 'nw_admin' OR public.is_org_nw_admin(organization_id))
    -- F47: never invite someone already active in another watch.
    AND NOT EXISTS (
      SELECT 1
      FROM public.organization_members om
      JOIN public.organizations o ON o.id = om.organization_id
      WHERE om.user_id = organization_members.user_id
        AND om.organization_id <> organization_members.organization_id
        AND om.status = 'active'
        AND o.type = 'nw_group'
    )
  );

DROP POLICY IF EXISTS org_members_org_status_update ON public.organization_members;
CREATE POLICY org_members_org_status_update ON public.organization_members
  FOR UPDATE TO authenticated
  USING (
    NOT public.is_platform_staff()
    AND organization_id IN (SELECT public.current_org_ids())
    AND EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND public.is_staff_role(cu.role::text)
    )
  )
  WITH CHECK (
    NOT public.is_platform_staff()
    AND organization_id IN (SELECT public.current_org_ids())
    AND EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND public.is_staff_role(cu.role::text)
    )
    AND status IN ('pending', 'active', 'suspended')
    AND member_role IN ('resident', 'patroller', 'nw_admin', 'committee')
    AND organization_id = (
      SELECT om.organization_id
      FROM public.organization_members om
      WHERE om.organization_id = organization_members.organization_id
        AND om.user_id = organization_members.user_id
    )
    AND user_id = (
      SELECT om.user_id
      FROM public.organization_members om
      WHERE om.organization_id = organization_members.organization_id
        AND om.user_id = organization_members.user_id
    )
    AND member_role = (
      SELECT om.member_role
      FROM public.organization_members om
      WHERE om.organization_id = organization_members.organization_id
        AND om.user_id = organization_members.user_id
    )
    -- F63: activating an nw_admin membership requires an nw_admin caller.
    AND (
      status IS DISTINCT FROM 'active'
      OR member_role IS DISTINCT FROM 'nw_admin'
      OR public.is_org_nw_admin(organization_id)
    )
    -- F47: staff cannot flip an unaccepted staff invite to active, and
    -- cannot activate someone already active in another watch.
    AND (
      status IS DISTINCT FROM 'active'
      OR NOT EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.organization_id = organization_members.organization_id
          AND om.user_id = organization_members.user_id
          AND om.invited_by_user_id IS NOT NULL
          AND om.invited_by_user_id <> om.user_id
          AND om.status = 'pending'
      )
    )
    AND (
      status IS DISTINCT FROM 'active'
      OR NOT EXISTS (
        SELECT 1
        FROM public.organization_members om
        JOIN public.organizations o ON o.id = om.organization_id
        WHERE om.user_id = organization_members.user_id
          AND om.organization_id <> organization_members.organization_id
          AND om.status = 'active'
          AND o.type = 'nw_group'
      )
    )
  );

NOTIFY pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  fn text;
  pol text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.current_org_ids()',
    'public.is_org_nw_admin(uuid)',
    'public.user_in_org(uuid,uuid)',
    'public.invite_org_member(uuid,uuid,text)',
    'public.set_org_member_status(uuid,uuid,text)',
    'public.admin_set_user_role(uuid,text)',
    'public.promote_org_requesters(uuid,uuid)'
  ] LOOP
    IF to_regprocedure(fn) IS NULL THEN
      problems := problems || (fn || ' missing');
    END IF;
  END LOOP;

  IF cardinality(problems) = 0 THEN
    FOREACH fn IN ARRAY ARRAY[
      'public.user_in_org(uuid,uuid)',
      'public.promote_org_requesters(uuid,uuid)'
    ] LOOP
      IF has_function_privilege('authenticated', fn, 'EXECUTE')
         OR has_function_privilege('anon', fn, 'EXECUTE') THEN
        problems := problems || (fn || ' is callable by clients');
      END IF;
    END LOOP;
    FOREACH fn IN ARRAY ARRAY[
      'public.current_org_ids()',
      'public.is_org_nw_admin(uuid)',
      'public.invite_org_member(uuid,uuid,text)',
      'public.set_org_member_status(uuid,uuid,text)',
      'public.admin_set_user_role(uuid,text)'
    ] LOOP
      IF has_function_privilege('anon', fn, 'EXECUTE') THEN
        problems := problems || (fn || ' is callable by anon');
      END IF;
      IF NOT has_function_privilege('authenticated', fn, 'EXECUTE') THEN
        problems := problems || (fn || ' not granted to authenticated');
      END IF;
    END LOOP;

    IF position('om.status <> ''active''' IN pg_get_functiondef('public.current_org_ids()'::regprocedure)) = 0 THEN
      problems := problems || 'current_org_ids legacy fallback is not membership-guarded'::text;
    END IF;
    IF position('is_global_app_staff' IN pg_get_functiondef('public.is_org_nw_admin(uuid)'::regprocedure)) = 0 THEN
      problems := problems || 'is_org_nw_admin does not allow global/platform staff'::text;
    END IF;
    IF position('organization_id <> p_org_id' IN pg_get_functiondef('public.promote_org_requesters(uuid,uuid)'::regprocedure)) = 0 THEN
      problems := problems || 'promote_org_requesters has no cross-watch skip'::text;
    END IF;
    IF position('organization_id = p_org_id' IN pg_get_functiondef('public.promote_org_requesters(uuid,uuid)'::regprocedure)) = 0 THEN
      problems := problems || 'promote_org_requesters does not pin users organization_id'::text;
    END IF;
    IF position('demote another NW admin' IN pg_get_functiondef('public.admin_set_user_role(uuid,text)'::regprocedure)) = 0 THEN
      problems := problems || 'admin_set_user_role has no demotion hierarchy rule'::text;
    END IF;
    IF position('has not accepted this invitation' IN pg_get_functiondef('public.set_org_member_status(uuid,uuid,text)'::regprocedure)) = 0 THEN
      problems := problems || 'set_org_member_status has no unaccepted-invite guard'::text;
    END IF;
    IF position('invited_by_user_id' IN pg_get_functiondef('public.set_org_member_status(uuid,uuid,text)'::regprocedure)) = 0 THEN
      problems := problems || 'set_org_member_status does not clear users org fields'::text;
    END IF;
  END IF;

  FOREACH pol IN ARRAY ARRAY[
    'org_members_org_invite_insert', 'org_members_org_status_update'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'organization_members' AND policyname = pol
    ) THEN
      problems := problems || ('policy ' || pol || ' missing');
    END IF;
  END LOOP;

  SELECT string_agg(policyname, ', ') INTO pol
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'organization_members'
    AND policyname IN ('org_members_org_invite_insert', 'org_members_org_status_update')
    AND position('is_org_nw_admin' IN coalesce(with_check, '')) = 0;
  IF pol IS NOT NULL THEN
    problems := problems || ('policies without nw_admin gate: ' || pol);
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'Security Batch 4: verification failed: %', array_to_string(problems, '; ');
  END IF;

  RAISE NOTICE 'OK: security_batch_4_membership_and_roles verified';
END
$verify$;

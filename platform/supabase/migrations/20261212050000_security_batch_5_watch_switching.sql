-- Security Batch 5 (findings F23, F43, F64): watch switching cannot self-activate
-- pending joins, and concurrent join/switch calls cannot dual-home a resident.
--
-- F23 (High): public.switch_my_watch() only special-cased 'active' and
-- 'suspended' memberships on the target watch, so a 'pending' row fell through
-- to INSERT ... ON CONFLICT DO UPDATE SET status = 'active' -- a resident could
-- activate their own pending join without review_watch_join / staff approval,
-- unlike join_watch() which returns status 'pending' for such a row.
--
-- F43/F64 (Low): join_watch() and switch_my_watch() read places_current_watch()
-- and existing memberships with no serialisation, so two concurrent calls for
-- the same user could both pass the checks and leave the user active in two
-- watches. Both RPCs now take a transaction-scoped advisory lock keyed on the
-- caller's user id BEFORE reading membership state, and a BEFORE trigger on
-- organization_members backstops every writer (RPCs, review flow, promote flow,
-- direct staff writes): a user may hold at most one 'active' membership in an
-- 'nw_group' organisation at a time. Other organisation types (security
-- companies, platform, ...) are unaffected, as are 'pending' memberships.
--
-- Compatibility: switch_my_watch() now returns
-- {status: 'pending', organization_id, name} for an already-pending row on the
-- target watch (same shape as join_watch), leaving any current active watch
-- and the pending row untouched. No legitimate flow expects two simultaneous
-- active nw_group memberships: places_current_watch(), join_watch(),
-- review_watch_join(), merge_suburb_request() and the suburb-approval trigger
-- all already enforce one active watch per person and skip people who are in
-- one. Existing rows are NOT rewritten by this migration (additive only); the
-- trigger only blocks writes that would create a second active nw_group
-- membership from now on.
--
-- Additive and idempotent; does not edit any historical migration. Ends with
-- NOTICE 'OK: security_batch_5_watch_switching verified'.

-- ---------------------------------------------------------------------------
-- Pre-check: everything this migration relies on must exist; change nothing
-- if anything is missing.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  missing text := '';
  t text;
  fn text;
  col record;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'organizations', 'organization_members'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      missing := missing || format(' table public.%s;', t);
    END IF;
  END LOOP;

  FOREACH fn IN ARRAY ARRAY[
    'public.places_join_member_role(uuid)',
    'public.places_current_watch(uuid)',
    'public.places_org_city(uuid)',
    'public.join_watch(uuid)',
    'public.switch_my_watch(uuid)',
    'auth.uid()'
  ]
  LOOP
    IF to_regprocedure(fn) IS NULL THEN
      missing := missing || format(' function %s;', fn);
    END IF;
  END LOOP;

  FOR col IN
    SELECT * FROM (VALUES
      ('users', 'id'), ('users', 'role'), ('users', 'organization_id'),
      ('users', 'active_organization_id'), ('users', 'home_suburb_id'),
      ('users', 'home_city_id'),
      ('organizations', 'id'), ('organizations', 'name'),
      ('organizations', 'type'), ('organizations', 'status'),
      ('organizations', 'primary_suburb_id'),
      ('organization_members', 'organization_id'),
      ('organization_members', 'user_id'),
      ('organization_members', 'member_role'),
      ('organization_members', 'status'),
      ('organization_members', 'joined_at')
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
    RAISE EXCEPTION 'security_batch_5_watch_switching pre-check failed, missing:%', missing;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- F43/F64 backstop: at most one active nw_group membership per user.
-- Fires before an INSERT, or an UPDATE of status/organization_id/user_id.
-- Takes the same per-user advisory lock as join_watch()/switch_my_watch() so
-- concurrent writers serialise and the second one re-checks against committed
-- state. Only 'nw_group' organisations are guarded (type lives on
-- organizations); security-company and platform memberships are untouched.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_guard_single_active_nw_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status <> 'active' OR NEW.user_id IS NULL OR NEW.organization_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- An update that keeps the same active row active in the same watch cannot
  -- create a second active membership.
  IF TG_OP = 'UPDATE'
     AND OLD.status = 'active'
     AND OLD.organization_id = NEW.organization_id
     AND OLD.user_id = NEW.user_id THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o
    WHERE o.id = NEW.organization_id AND o.type = 'nw_group'
  ) THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('watch_membership:' || NEW.user_id::text));

  IF EXISTS (
    SELECT 1
    FROM public.organization_members om
    JOIN public.organizations o ON o.id = om.organization_id
    WHERE om.user_id = NEW.user_id
      AND om.organization_id <> NEW.organization_id
      AND om.status = 'active'
      AND o.type = 'nw_group'
  ) THEN
    RAISE EXCEPTION 'A person can only be active in one watch at a time. Move them out of their current watch first.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.trg_guard_single_active_nw_group() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS organization_members_single_active_nw_group ON public.organization_members;
CREATE TRIGGER organization_members_single_active_nw_group
  BEFORE INSERT OR UPDATE OF status, organization_id, user_id ON public.organization_members
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_guard_single_active_nw_group();

-- ---------------------------------------------------------------------------
-- join_watch: same behaviour as before, but serialised per user. The advisory
-- lock is taken before any membership read (own status on this watch and
-- places_current_watch), so a concurrent join_watch()/switch_my_watch() for
-- the same caller cannot slip a second active membership past the checks.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_watch(p_org_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role text;
  v_org record;
  v_mine text;
  v_current uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Please sign in to join a watch.' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('watch_membership:' || v_uid::text));

  SELECT o.id, o.name, o.primary_suburb_id INTO v_org
  FROM public.organizations o
  WHERE o.id = p_org_id AND o.type = 'nw_group' AND o.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That watch isn''t taking new members right now. Refresh the list.' USING ERRCODE = '22023';
  END IF;

  SELECT om.status INTO v_mine
  FROM public.organization_members om
  WHERE om.organization_id = p_org_id AND om.user_id = v_uid;
  IF v_mine = 'active' THEN
    RETURN jsonb_build_object('status', 'already_member', 'organization_id', v_org.id, 'name', v_org.name);
  ELSIF v_mine = 'pending' THEN
    RETURN jsonb_build_object('status', 'pending', 'organization_id', v_org.id, 'name', v_org.name);
  ELSIF v_mine IS NOT NULL THEN
    RAISE EXCEPTION 'Please ask the watch admins to add you back to this watch.' USING ERRCODE = '22023';
  END IF;

  v_role := public.places_join_member_role(v_uid);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Your account type can''t join a watch here. Please ask support to add you.' USING ERRCODE = '42501';
  END IF;

  v_current := public.places_current_watch(v_uid);
  IF v_current IS NOT NULL THEN
    RAISE EXCEPTION 'You''re already in a watch. If you''ve moved, please ask support to move you.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.organization_members (organization_id, user_id, member_role, status)
  VALUES (v_org.id, v_uid, v_role, 'active')
  ON CONFLICT (organization_id, user_id) DO NOTHING;

  UPDATE public.users
  SET organization_id = coalesce(organization_id, v_org.id),
      active_organization_id = coalesce(active_organization_id, v_org.id),
      home_suburb_id = coalesce(home_suburb_id, v_org.primary_suburb_id)
  WHERE id = v_uid;

  RETURN jsonb_build_object('status', 'joined', 'organization_id', v_org.id, 'name', v_org.name);
END;
$$;
COMMENT ON FUNCTION public.join_watch(uuid) IS
  'SA places P3: a signed-in resident or patroller joins an approved watch (same rule as choosing an area at sign-up). One watch per person.';
REVOKE ALL ON FUNCTION public.join_watch(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_watch(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- switch_my_watch: F23 + F43/F64.
--
-- * The per-user advisory lock is taken before any membership read/delete.
-- * A 'pending' row on the target watch now returns {status: 'pending', ...}
--   exactly like join_watch(), without touching the caller's current watch,
--   other pending waits, or the pending row: only review_watch_join() / staff
--   approval (or the suburb-approval trigger) may activate a pending row.
-- * The INSERT ... ON CONFLICT DO UPDATE is additionally guarded with
--   WHERE organization_members.status <> 'pending', and the result is
--   re-checked afterwards, so a pending row can never be raised to 'active'
--   by this function even if it changed concurrently after the first read.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.switch_my_watch(p_org_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_org record;
  v_role text;
  v_from record;
  v_mine text;
  v_after text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Please sign in to change your watch.' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('watch_membership:' || v_uid::text));

  SELECT o.id, o.name, o.primary_suburb_id INTO v_org
  FROM public.organizations o
  WHERE o.id = p_org_id AND o.type = 'nw_group' AND o.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That watch isn''t taking new members right now. Refresh the list.' USING ERRCODE = '22023';
  END IF;

  SELECT om.status INTO v_mine
  FROM public.organization_members om
  WHERE om.organization_id = p_org_id AND om.user_id = v_uid;
  IF v_mine = 'active' THEN
    RETURN jsonb_build_object('status', 'already_member', 'organization_id', v_org.id, 'name', v_org.name);
  ELSIF v_mine = 'pending' THEN
    RETURN jsonb_build_object('status', 'pending', 'organization_id', v_org.id, 'name', v_org.name);
  ELSIF v_mine = 'suspended' THEN
    RAISE EXCEPTION 'Please ask the watch admins to add you back to this watch.' USING ERRCODE = '22023';
  END IF;

  v_role := public.places_join_member_role(v_uid);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Your account type can''t change watch here. Please ask support to move you.' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.organization_members om
    JOIN public.organizations o ON o.id = om.organization_id
    WHERE om.user_id = v_uid AND om.status = 'active' AND o.type = 'nw_group'
      AND om.member_role NOT IN ('resident', 'patroller')
  ) THEN
    RAISE EXCEPTION 'You help run a watch, so support needs to move you. Please ask support.' USING ERRCODE = '42501';
  END IF;

  SELECT o.id, o.name INTO v_from
  FROM public.organizations o
  WHERE o.id = public.places_current_watch(v_uid);

  -- Leave the old watch (and any other join waits), then join the new one.
  DELETE FROM public.organization_members om
  USING public.organizations o
  WHERE om.user_id = v_uid
    AND om.organization_id = o.id
    AND o.type = 'nw_group'
    AND o.status = 'active'
    AND om.organization_id <> v_org.id
    AND om.member_role IN ('resident', 'patroller')
    AND om.status IN ('active', 'pending');

  INSERT INTO public.organization_members (organization_id, user_id, member_role, status)
  VALUES (v_org.id, v_uid, v_role, 'active')
  ON CONFLICT (organization_id, user_id) DO UPDATE
    SET status = 'active', member_role = EXCLUDED.member_role
    WHERE public.organization_members.status <> 'pending';

  -- Defence in depth: if the target row is somehow still pending (it became
  -- pending after the read above), refuse rather than point the profile at a
  -- watch the caller has not been approved for. Raising rolls back the whole
  -- switch, including the deletes above, so the current watch is preserved.
  SELECT om.status INTO v_after
  FROM public.organization_members om
  WHERE om.organization_id = v_org.id AND om.user_id = v_uid;
  IF v_after IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Your request to join this watch is still waiting for approval.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.users
  SET organization_id = v_org.id,
      active_organization_id = v_org.id,
      home_suburb_id = v_org.primary_suburb_id,
      home_city_id = coalesce(public.places_org_city(v_org.id), home_city_id)
  WHERE id = v_uid;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_from.id IS NULL THEN 'joined' ELSE 'switched' END,
    'organization_id', v_org.id,
    'name', v_org.name,
    'from_name', v_from.name
  );
END;
$$;
COMMENT ON FUNCTION public.switch_my_watch(uuid) IS
  'SA places P4: a resident or patroller moves to another approved watch (active straight away, like joining). Watch admins and committee members are refused. A pending join on the target watch is returned as pending and never self-activated.';
REVOKE ALL ON FUNCTION public.switch_my_watch(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.switch_my_watch(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  problems text := '';
  fn text;
  src text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.join_watch(uuid)',
    'public.switch_my_watch(uuid)'
  ]
  LOOP
    IF to_regprocedure(fn) IS NULL THEN
      problems := problems || format(' function %s missing;', fn);
      CONTINUE;
    END IF;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(fn)) THEN
      problems := problems || format(' function %s is not SECURITY DEFINER;', fn);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) cfg
                   WHERE p.oid = to_regprocedure(fn) AND cfg LIKE 'search_path=%') THEN
      problems := problems || format(' function %s has no fixed search_path;', fn);
    END IF;
    IF has_function_privilege('anon', fn, 'EXECUTE') THEN
      problems := problems || format(' function %s callable by anon;', fn);
    END IF;
    IF NOT has_function_privilege('authenticated', fn, 'EXECUTE') THEN
      problems := problems || format(' function %s not callable by authenticated;', fn);
    END IF;
    SELECT p.prosrc INTO src FROM pg_proc p WHERE p.oid = to_regprocedure(fn);
    IF src NOT LIKE '%pg_advisory_xact_lock%' THEN
      problems := problems || format(' function %s does not take the advisory lock;', fn);
    END IF;
    IF src NOT LIKE '%watch_membership:%' THEN
      problems := problems || format(' function %s advisory lock is not keyed on the caller;', fn);
    END IF;
    IF position('pg_advisory_xact_lock' IN src) > position('places_current_watch' IN src)
       AND src LIKE '%places_current_watch%' THEN
      problems := problems || format(' function %s reads membership state before taking the advisory lock;', fn);
    END IF;
  END LOOP;

  SELECT p.prosrc INTO src FROM pg_proc p WHERE p.oid = to_regprocedure('public.switch_my_watch(uuid)');
  IF src IS NOT NULL AND src NOT LIKE '%status <> ''pending''%' THEN
    problems := problems || ' switch_my_watch ON CONFLICT guard (status <> pending) missing;';
  END IF;
  IF src IS NOT NULL AND src NOT LIKE '%v_mine = ''pending''%' THEN
    problems := problems || ' switch_my_watch pending early-return missing;';
  END IF;

  IF to_regprocedure('public.trg_guard_single_active_nw_group()') IS NULL THEN
    problems := problems || ' function public.trg_guard_single_active_nw_group() missing;';
  ELSE
    IF has_function_privilege('anon', 'public.trg_guard_single_active_nw_group()', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.trg_guard_single_active_nw_group()', 'EXECUTE') THEN
      problems := problems || ' trigger function callable by clients;';
    END IF;
    SELECT p.prosrc INTO src FROM pg_proc p WHERE p.oid = to_regprocedure('public.trg_guard_single_active_nw_group()');
    IF src NOT LIKE '%nw_group%' THEN
      problems := problems || ' trigger function does not scope to nw_group;';
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgname = 'organization_members_single_active_nw_group'
                   AND tgrelid = 'public.organization_members'::regclass
                   AND NOT tgisinternal) THEN
    problems := problems || ' organization_members_single_active_nw_group trigger missing;';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'security_batch_5_watch_switching verification failed:%', problems;
  END IF;

  RAISE NOTICE 'OK: security_batch_5_watch_switching verified';
END $$;

NOTIFY pgrst, 'reload schema';

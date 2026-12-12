-- Security Batch 6 (findings F20, F05, F17, F12, F62, F19).
--
-- PII guards: residents stop receiving other households' contact details,
-- street addresses, ID documents, staff-directory rows, next-of-kin phones,
-- patroller phones and vehicle plates. Additive and idempotent; safe to
-- re-run. Does not edit any historical migration.
--
-- F20: list_sos_board_alerts() — rows other than the caller's own require
--   is_sos_responder() or can_view_criminal_intelligence(). A resident gets
--   only their own SOS rows (never a neighbour's email, phone or address).
-- F05: resident_profiles_select_org — another household's profile is visible
--   only to staff verifiers (is_resident_staff_verifier(), which includes
--   platform/global staff) inside resident_in_caller_scope(). Self-SELECT
--   is unchanged. platform/web reads other households' profiles only from
--   staff/patroller-gated pages (AdminResidents, AdminDirectoryProfiles);
--   resident-facing pages read only the caller's own profile row.
-- F17: list_users_for_staff() — watch-staff gate restored (nw_admin /
--   committee, plus platform/global staff; admin/technical_support are
--   global staff). list_neighborhood_next_of_kin() — staff/responders only
--   via is_sos_responder() (patrollers keep SOS next-of-kin lookup);
--   plain residents get zero rows from both. platform/web calls both only
--   from AdminResidents (staff/patroller route) and UserManagement /
--   AdminDirectoryProfiles (admin panel).
-- F12: get_active_patroller_avatars() and get_patroller_garage_for_map() —
--   patrollers/responders/staff only (is_sos_responder() or
--   car_can_patrol()); plain residents get zero rows. platform/web mounts
--   the live map only on the admin dashboard and enriches patrol rows for
--   patrollers/staff, who keep passing the gate.
-- F62: list_pending_residents_for_vouch() — no raw users.address or
--   resident_profiles.home_address. Returns user_id, full_name,
--   street_label, avatar_url, created_at, vouch_count, vouched_by_me.
--   street_label is still derived server-side (house number stripped).
-- F19: list_emergency_contact_candidates() — no neighbour phone. Returns
--   user_id, full_name, street_label. set_my_emergency_contact() is
--   unchanged and still copies the live phone server-side when a
--   neighbour is picked.
--
-- Requires helpers already in the chain: current_org_ids,
-- working_organization_id, is_global_app_staff, is_platform_staff,
-- is_sos_responder, can_view_criminal_intelligence, car_can_patrol,
-- is_resident_staff_verifier, resident_in_caller_scope,
-- is_verified_household, resident_street_label, is_household_directory_role.
-- Run the whole file at once in the Supabase SQL editor. It is one
-- transaction: if the verification at the end fails, nothing is kept.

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
    'users', 'resident_profiles', 'sos_alerts', 'incidents', 'organizations',
    'organization_members', 'suburbs', 'active_patrols', 'user_vehicles',
    'resident_verification_vouchers'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      missing := missing || format(' table public.%s;', t);
    END IF;
  END LOOP;

  FOREACH fn IN ARRAY ARRAY[
    'auth.uid()',
    'public.current_org_ids()',
    'public.working_organization_id()',
    'public.is_global_app_staff()',
    'public.is_platform_staff()',
    'public.is_sos_responder()',
    'public.can_view_criminal_intelligence()',
    'public.car_can_patrol(uuid)',
    'public.is_resident_staff_verifier()',
    'public.resident_in_caller_scope(uuid)',
    'public.is_verified_household(uuid)',
    'public.resident_street_label(text)',
    'public.is_household_directory_role(text)',
    'public.list_sos_board_alerts()',
    'public.list_users_for_staff()',
    'public.list_neighborhood_next_of_kin()',
    'public.get_active_patroller_avatars()',
    'public.get_patroller_garage_for_map()',
    'public.list_pending_residents_for_vouch()',
    'public.list_emergency_contact_candidates()'
  ]
  LOOP
    IF to_regprocedure(fn) IS NULL THEN
      missing := missing || format(' function %s;', fn);
    END IF;
  END LOOP;

  FOR col IN
    SELECT * FROM (VALUES
      ('users', 'role'), ('users', 'organization_id'), ('users', 'phone'),
      ('users', 'address'), ('users', 'active_organization_id'),
      ('users', 'emergency_contact_name'), ('users', 'emergency_contact_phone'),
      ('users', 'emergency_contact_user_id'),
      ('users', 'emergency_contact_relationship'),
      ('users', 'emergency_contact_2_name'),
      ('users', 'emergency_contact_2_phone'),
      ('users', 'emergency_contact_2_user_id'),
      ('users', 'emergency_contact_2_relationship'),
      ('resident_profiles', 'user_id'), ('resident_profiles', 'home_address'),
      ('resident_profiles', 'verification_date'),
      ('sos_alerts', 'resident_id'), ('sos_alerts', 'organization_id'),
      ('sos_alerts', 'incident_id'),
      ('incidents', 'organization_id'),
      ('organizations', 'primary_suburb_id'),
      ('active_patrols', 'user_id'), ('active_patrols', 'organization_id'),
      ('user_vehicles', 'user_id'), ('user_vehicles', 'registration')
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
    RAISE EXCEPTION 'security_batch_6_pii_guards pre-check failed, missing:%', missing;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- F20: SOS board — other households' rows need responder/intelligence role.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.list_sos_board_alerts()
RETURNS TABLE (
  id uuid,
  created_at timestamptz,
  incident_id uuid,
  resident_id uuid,
  trigger_type text,
  escalation_level smallint,
  acknowledged_at timestamptz,
  acknowledged_by_user_id uuid,
  resolved_at timestamptz,
  resolved_by_user_id uuid,
  acknowledged_by_name text,
  resolved_by_name text,
  organization_id uuid,
  organization_name text,
  incident_status text,
  incident_description text,
  incident_location text,
  full_name text,
  email text,
  phone text,
  address text,
  home_address text,
  avatar_url text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    s.id,
    s.created_at,
    s.incident_id,
    s.resident_id,
    s.trigger_type,
    s.escalation_level,
    s.acknowledged_at,
    s.acknowledged_by_user_id,
    s.resolved_at,
    s.resolved_by_user_id,
    COALESCE(NULLIF(trim(ack.full_name), ''), ack.email::text),
    COALESCE(NULLIF(trim(res.full_name), ''), res.email::text),
    COALESCE(s.organization_id, i.organization_id, u.organization_id),
    COALESCE(NULLIF(trim(o.name), ''), NULLIF(trim(sub.name), '')),
    i.status,
    i.description,
    i.location,
    u.full_name,
    u.email,
    u.phone,
    u.address,
    rp.home_address,
    u.avatar_url
  FROM public.sos_alerts s
  LEFT JOIN public.incidents i ON i.id = s.incident_id
  LEFT JOIN public.users u ON u.id = s.resident_id
  LEFT JOIN public.resident_profiles rp ON rp.user_id = s.resident_id
  LEFT JOIN public.users ack ON ack.id = s.acknowledged_by_user_id
  LEFT JOIN public.users res ON res.id = s.resolved_by_user_id
  LEFT JOIN public.organizations o
    ON o.id = COALESCE(s.organization_id, i.organization_id, u.organization_id)
  LEFT JOIN public.suburbs sub
    ON sub.id = COALESCE(o.primary_suburb_id, u.home_suburb_id)
  WHERE
    auth.uid() IS NOT NULL
    AND (
      s.resident_id = auth.uid()
      OR (
        (public.is_sos_responder() OR public.can_view_criminal_intelligence())
        AND (
          COALESCE(s.organization_id, i.organization_id, u.organization_id) IN (
            SELECT public.current_org_ids()
          )
          OR (
            COALESCE(s.organization_id, i.organization_id, u.organization_id) IS NULL
            AND EXISTS (
              SELECT 1
              FROM public.organizations wo
              WHERE wo.id IN (SELECT public.current_org_ids())
                AND lower(wo.name) LIKE '%theescombe%'
            )
          )
        )
      )
    )
  ORDER BY s.created_at DESC
  LIMIT 100;
$$;

REVOKE ALL ON FUNCTION public.list_sos_board_alerts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_sos_board_alerts() TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_sos_board_alerts() TO service_role;

COMMENT ON FUNCTION public.list_sos_board_alerts() IS
  'SOS board: callers see their own alerts; other households only for SOS responders / intelligence roles in the working area.';

-- ---------------------------------------------------------------------------
-- F05: resident_profiles SELECT — self, or staff verifier within scope.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS resident_profiles_select_org ON public.resident_profiles;
CREATE POLICY resident_profiles_select_org ON public.resident_profiles
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      (
        public.is_global_app_staff()
        OR public.is_platform_staff()
        OR public.is_resident_staff_verifier()
      )
      AND public.resident_in_caller_scope(user_id)
    )
  );

-- ---------------------------------------------------------------------------
-- F17: staff directory RPCs — watch staff / responders only, never residents.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.list_users_for_staff()
RETURNS SETOF public.users
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT u.*
  FROM public.users u
  WHERE (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR EXISTS (
        SELECT 1
        FROM public.users cu
        WHERE cu.id = auth.uid()
          AND replace(lower(trim(cu.role::text)), '-', '_') IN (
            'nw_admin',
            'committee'
          )
      )
    )
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR u.organization_id IN (SELECT public.current_org_ids())
    )
  ORDER BY u.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.list_users_for_staff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_users_for_staff() TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_users_for_staff() TO service_role;

COMMENT ON FUNCTION public.list_users_for_staff() IS
  'Staff directory: watch staff (nw_admin/committee) and platform/global staff only; plain residents get zero rows.';

DROP FUNCTION IF EXISTS public.list_neighborhood_next_of_kin();

CREATE FUNCTION public.list_neighborhood_next_of_kin()
RETURNS TABLE (
  user_id uuid,
  emergency_contact_name text,
  emergency_contact_phone text,
  emergency_contact_user_id uuid,
  emergency_contact_relationship text,
  emergency_contact_2_name text,
  emergency_contact_2_phone text,
  emergency_contact_2_user_id uuid,
  emergency_contact_2_relationship text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    u.id,
    u.emergency_contact_name,
    u.emergency_contact_phone,
    u.emergency_contact_user_id,
    u.emergency_contact_relationship,
    u.emergency_contact_2_name,
    u.emergency_contact_2_phone,
    u.emergency_contact_2_user_id,
    u.emergency_contact_2_relationship
  FROM public.users u
  WHERE public.is_sos_responder()
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR u.organization_id IN (SELECT public.current_org_ids())
    );
$$;

REVOKE ALL ON FUNCTION public.list_neighborhood_next_of_kin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_neighborhood_next_of_kin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_neighborhood_next_of_kin() TO service_role;

COMMENT ON FUNCTION public.list_neighborhood_next_of_kin() IS
  'Next-of-kin for staff/responders (incl. patrollers) in scope only; plain residents get zero rows.';

-- ---------------------------------------------------------------------------
-- F12: live-map RPCs — patrollers/responders/staff only, never residents.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_active_patroller_avatars();

CREATE FUNCTION public.get_active_patroller_avatars()
RETURNS TABLE (user_id uuid, avatar_url text, phone text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT u.id AS user_id, u.avatar_url, u.phone
  FROM public.active_patrols ap
  INNER JOIN public.users u ON u.id = ap.user_id
  WHERE (public.is_sos_responder() OR public.car_can_patrol(auth.uid()))
    AND (
      ap.organization_id IN (SELECT public.current_org_ids())
      OR ap.organization_id IS NOT DISTINCT FROM public.working_organization_id()
      OR (
        ap.organization_id IS NULL
        AND public.working_organization_id() IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.organizations o
          WHERE o.id = public.working_organization_id()
            AND o.name ILIKE '%theescombe%'
        )
      )
    );
$$;

REVOKE ALL ON FUNCTION public.get_active_patroller_avatars() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_active_patroller_avatars() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_patroller_avatars() TO service_role;

COMMENT ON FUNCTION public.get_active_patroller_avatars() IS
  'Avatar/phone for active patrollers in the caller''s org(s); patrollers/responders/staff only, plain residents get zero rows.';

CREATE OR REPLACE FUNCTION public.get_patroller_garage_for_map()
RETURNS TABLE (
  id uuid,
  user_id uuid,
  color text,
  is_primary boolean,
  make_model text,
  registration text,
  vehicle_type text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    v.id,
    v.user_id,
    v.color,
    COALESCE(v.is_primary, false) AS is_primary,
    v.make_model,
    v.registration,
    v.vehicle_type
  FROM public.user_vehicles v
  WHERE (public.is_sos_responder() OR public.car_can_patrol(auth.uid()))
    AND EXISTS (
      SELECT 1
      FROM public.active_patrols ap
      WHERE ap.user_id = v.user_id
        AND (
          ap.organization_id IN (SELECT public.current_org_ids())
          OR ap.organization_id IS NOT DISTINCT FROM public.working_organization_id()
        )
    );
$$;

REVOKE ALL ON FUNCTION public.get_patroller_garage_for_map() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_patroller_garage_for_map() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_patroller_garage_for_map() TO service_role;

COMMENT ON FUNCTION public.get_patroller_garage_for_map() IS
  'Vehicles for active patrollers in the caller''s working org(s); patrollers/responders/staff only, plain residents get zero rows.';

-- ---------------------------------------------------------------------------
-- F62: pending-vouch list — street label only, no raw address columns.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.list_pending_residents_for_vouch();

CREATE FUNCTION public.list_pending_residents_for_vouch()
RETURNS TABLE (
  user_id uuid,
  full_name text,
  street_label text,
  avatar_url text,
  created_at timestamptz,
  vouch_count integer,
  vouched_by_me boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    u.id,
    u.full_name,
    public.resident_street_label(coalesce(nullif(trim(rp.home_address), ''), u.address)),
    u.avatar_url,
    u.created_at,
    coalesce(v.vouch_count, 0)::integer,
    coalesce(v.vouched_by_me, false)
  FROM public.users u
  LEFT JOIN public.resident_profiles rp ON rp.user_id = u.id
  LEFT JOIN LATERAL (
    SELECT
      count(*)::integer AS vouch_count,
      bool_or(vv.voucher_user_id = auth.uid()) AS vouched_by_me
    FROM public.resident_verification_vouchers vv
    WHERE vv.resident_user_id = u.id
  ) v ON true
  WHERE (
      public.is_verified_household(auth.uid())
      OR public.is_resident_staff_verifier()
    )
    AND public.resident_in_caller_scope(u.id)
    AND u.id <> auth.uid()
    AND replace(lower(trim(u.role::text)), '-', '_') IN ('resident', 'user')
    AND rp.verification_date IS NULL
  ORDER BY u.full_name NULLS LAST, u.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.list_pending_residents_for_vouch() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_pending_residents_for_vouch() TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_pending_residents_for_vouch() TO service_role;

COMMENT ON FUNCTION public.list_pending_residents_for_vouch() IS
  'Pending households for vouching: street label only; never raw address or home_address.';

-- ---------------------------------------------------------------------------
-- F19: emergency-contact candidates — no neighbour phone.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.list_emergency_contact_candidates();

CREATE FUNCTION public.list_emergency_contact_candidates()
RETURNS TABLE (
  user_id uuid,
  full_name text,
  street_label text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    u.id,
    u.full_name,
    public.resident_street_label(coalesce(nullif(trim(rp.home_address), ''), u.address))
  FROM public.users u
  LEFT JOIN public.resident_profiles rp ON rp.user_id = u.id
  WHERE auth.uid() IS NOT NULL
    AND u.id <> auth.uid()
    AND public.resident_in_caller_scope(u.id)
    AND public.is_household_directory_role(u.role::text)
  ORDER BY u.full_name NULLS LAST, u.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.list_emergency_contact_candidates() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_emergency_contact_candidates() TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_emergency_contact_candidates() TO service_role;

COMMENT ON FUNCTION public.list_emergency_contact_candidates() IS
  'Same-neighborhood household directory for picking next of kin. Name and street only; phone is copied server-side by set_my_emergency_contact.';

-- ---------------------------------------------------------------------------
-- Verification: policy tightened, gated RPCs present, PII columns gone.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  policy_qual text;
  pending_result text;
  candidates_result text;
BEGIN
  SELECT qual INTO policy_qual
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'resident_profiles'
    AND policyname = 'resident_profiles_select_org';

  IF policy_qual IS NULL THEN
    RAISE EXCEPTION 'security_batch_6_pii_guards verification failed, missing policy resident_profiles_select_org';
  END IF;

  IF policy_qual NOT LIKE '%is_resident_staff_verifier%' THEN
    RAISE EXCEPTION 'security_batch_6_pii_guards verification failed, resident_profiles_select_org lacks staff-verifier gate: %', policy_qual;
  END IF;

  SELECT pg_get_function_result(oid) INTO pending_result
  FROM pg_proc
  WHERE proname = 'list_pending_residents_for_vouch'
    AND pronamespace = 'public'::regnamespace;

  IF pending_result IS NULL THEN
    RAISE EXCEPTION 'security_batch_6_pii_guards verification failed, missing list_pending_residents_for_vouch';
  END IF;

  IF pending_result LIKE '%home_address%' OR pending_result LIKE '%address text%' THEN
    RAISE EXCEPTION 'security_batch_6_pii_guards verification failed, list_pending_residents_for_vouch still returns raw address: %', pending_result;
  END IF;

  SELECT pg_get_function_result(oid) INTO candidates_result
  FROM pg_proc
  WHERE proname = 'list_emergency_contact_candidates'
    AND pronamespace = 'public'::regnamespace;

  IF candidates_result IS NULL THEN
    RAISE EXCEPTION 'security_batch_6_pii_guards verification failed, missing list_emergency_contact_candidates';
  END IF;

  IF candidates_result LIKE '%phone%' THEN
    RAISE EXCEPTION 'security_batch_6_pii_guards verification failed, list_emergency_contact_candidates still returns phone: %', candidates_result;
  END IF;

  RAISE NOTICE 'OK: security_batch_6_pii_guards verified';
END $$;

NOTIFY pgrst, 'reload schema';

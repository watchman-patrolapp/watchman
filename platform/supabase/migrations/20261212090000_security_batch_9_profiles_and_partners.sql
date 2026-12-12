-- =============================================================================
-- 20261212090000_security_batch_9_profiles_and_partners.sql
-- Security Batch 9 (F14, F22, F45, F66, F16, F28, F27). Additive and
-- idempotent: safe to re-run. Changes NO rows. It only adds/replaces
-- triggers, policies and two partner-coverage helper functions.
--
--   F14  resident_profiles.verification_date / verification_admin_id /
--        verification_method can no longer be set or altered by a
--        signed-in resident on their own (or anyone else's) profile.
--        Direct client writes are allowed only for resident staff
--        verifiers (public.is_resident_staff_verifier(), which already
--        covers platform/global staff). SECURITY DEFINER verification
--        RPCs (verify_resident_as_staff, mark_resident_verified, vouch
--        flows) and service_role writes do not run as the client, so
--        they pass through unchanged. Normal self-profile edits
--        (address, notes, patroller request, ...) still work.
--   F22  security_partner_can_view() now requires a non-empty
--        my_security_company_ids() (or platform/global staff), and
--        security_partner_coverage_areas() returns ONLY watches in
--        suburbs with an active security_assignments row for one of
--        the caller's security companies. The blanket fallbacks from
--        20260815062000/20260815063000 (whole default city, watches
--        with city_id IS NULL, the Theescombe pilot row, and "every
--        registered watch in the city") are gone.
--   F45  criminal_profiles.created_by (a legacy text column) is forced
--        to auth.uid()::text on client INSERT and frozen on client
--        UPDATE, unless the caller is service_role or platform/global
--        staff.
--   F66  city_hub_posts.created_by_user_id is pinned to auth.uid() on
--        client INSERT and immutable on client UPDATE, and
--        author_organization_id must be in current_org_ids() (unless
--        platform/global staff or service_role). The insert/update
--        RLS policies are tightened to match.
--   F16  resident_away_periods direct writes must carry an
--        organization_id IN (SELECT current_org_ids()) as well as
--        user_id::text = auth.uid()::text, so an away row cannot be
--        stamped onto another watch. The SECURITY DEFINER
--        set_resident_away RPC (which resolves the caller's own
--        organisation) is unaffected.
--   F28  resident_security_memberships: a signed-in resident can no
--        longer set membership_status = 'verified' or set/alter
--        verified_at / verified_by_user_id on their own membership.
--        Only review_security_membership (SECURITY DEFINER),
--        security staff of the membership's company, platform/global
--        staff, or service_role can verify.
--   F27  hotspot_camera_checks INSERT/UPDATE/DELETE now require
--        is_hotspot_staff() AND camera_spot_readable() on the target
--        camera spot, in addition to created_by::text = auth.uid()::text.
--        The camera-visibility SELECT policy is unchanged.
--
-- All guards only police direct client writes: the trigger functions are
-- SECURITY INVOKER and return immediately when current_user is not
-- 'authenticated'/'anon' (service_role, postgres, and SECURITY DEFINER
-- RPCs therefore pass through). User-id comparisons against auth.uid()
-- are cast ::text = auth.uid()::text because some legacy columns are
-- text while auth.uid() is uuid.
--
-- Run the whole file at once in the Supabase SQL editor. A multi-statement
-- run is one transaction, so if the verification block at the end fails,
-- nothing in this file is kept.
-- =============================================================================

-- 0) Preconditions ------------------------------------------------------------
DO $pre$
DECLARE
  missing text := '';
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.is_resident_staff_verifier()',
    'public.is_global_app_staff()',
    'public.is_platform_staff()',
    'public.current_org_ids()',
    'public.my_security_company_ids()',
    'public.is_hotspot_staff()',
    'public.camera_spot_readable(uuid)'
  ] LOOP
    IF to_regprocedure(fn) IS NULL THEN
      missing := missing || fn || ' ';
    END IF;
  END LOOP;
  IF to_regprocedure('auth.uid()') IS NULL THEN
    missing := missing || 'auth.uid() ';
  END IF;
  IF missing <> '' THEN
    RAISE EXCEPTION 'security_batch_9 preconditions failed, missing functions: %', missing;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'resident_profiles'
      AND column_name IN ('verification_date', 'verification_admin_id', 'verification_method')
    GROUP BY table_name HAVING count(*) = 3
  ) THEN
    RAISE EXCEPTION 'resident_profiles verification columns are missing.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'criminal_profiles'
                   AND column_name = 'created_by') THEN
    RAISE EXCEPTION 'criminal_profiles.created_by is missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'city_hub_posts'
      AND column_name IN ('created_by_user_id', 'author_organization_id')
    GROUP BY table_name HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION 'city_hub_posts author columns are missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'resident_away_periods'
      AND column_name IN ('user_id', 'organization_id')
    GROUP BY table_name HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION 'resident_away_periods columns are missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'resident_security_memberships'
      AND column_name IN ('membership_status', 'verified_at', 'verified_by_user_id', 'security_company_id')
    GROUP BY table_name HAVING count(*) = 4
  ) THEN
    RAISE EXCEPTION 'resident_security_memberships verification columns are missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'hotspot_camera_checks'
      AND column_name IN ('camera_spot_id', 'created_by')
    GROUP BY table_name HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION 'hotspot_camera_checks columns are missing.';
  END IF;

  IF to_regclass('public.security_assignments') IS NULL
     OR to_regclass('public.organizations') IS NULL
     OR to_regclass('public.suburbs') IS NULL
     OR to_regclass('public.organization_suburbs') IS NULL THEN
    RAISE EXCEPTION 'security_assignments / organizations / suburbs / organization_suburbs missing.';
  END IF;
END
$pre$;

-- =============================================================================
-- F14: residents cannot self-verify their household
-- =============================================================================
CREATE OR REPLACE FUNCTION public.trg_batch9_guard_resident_verification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF coalesce(public.is_resident_staff_verifier(), false)
     OR coalesce(public.is_global_app_staff(), false)
     OR coalesce(public.is_platform_staff(), false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.verification_date IS NOT NULL
       OR NEW.verification_admin_id IS NOT NULL
       OR NEW.verification_method IS NOT NULL THEN
      RAISE EXCEPTION 'forbidden: only staff can verify a household';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.verification_date IS DISTINCT FROM OLD.verification_date
       OR NEW.verification_admin_id IS DISTINCT FROM OLD.verification_admin_id
       OR NEW.verification_method IS DISTINCT FROM OLD.verification_method THEN
      RAISE EXCEPTION 'forbidden: only staff can verify a household';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_batch9_guard_resident_verification() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_batch9_guard_resident_verification() TO authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_batch9_guard_resident_verification ON public.resident_profiles;
CREATE TRIGGER zzz_batch9_guard_resident_verification
  BEFORE INSERT OR UPDATE OF verification_date, verification_admin_id, verification_method
  ON public.resident_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_batch9_guard_resident_verification();

-- =============================================================================
-- F22: security_admin coverage is only explicitly assigned watches
-- =============================================================================
CREATE OR REPLACE FUNCTION public.security_partner_can_view()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT public.is_global_app_staff()
    OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.my_security_company_ids());
$$;

REVOKE ALL ON FUNCTION public.security_partner_can_view() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.security_partner_can_view() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.security_partner_coverage_areas()
RETURNS TABLE (
  suburb_id uuid,
  suburb_name text,
  assignment_type text,
  organization_id uuid,
  organization_name text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  WITH my_companies AS (
    SELECT o.id
    FROM public.organizations o
    WHERE o.id IN (SELECT public.my_security_company_ids())
      AND o.type = 'security_company'
  ),
  explicit AS (
    -- Watches linked to an assigned suburb via organization_suburbs.
    SELECT
      s.id AS suburb_id,
      s.name AS suburb_name,
      sa.assignment_type,
      nw.id AS organization_id,
      nw.name AS organization_name
    FROM public.security_assignments sa
    JOIN my_companies c ON c.id = sa.security_company_id
    JOIN public.suburbs s ON s.id = sa.suburb_id
    LEFT JOIN public.organization_suburbs os
      ON os.suburb_id = s.id AND os.active = true
    LEFT JOIN public.organizations nw
      ON nw.id = os.organization_id
     AND nw.type = 'nw_group'
     AND coalesce(nw.status, '') <> 'suspended'
    WHERE sa.active = true
    UNION ALL
    -- Watches whose primary suburb is an assigned suburb.
    SELECT
      s.id AS suburb_id,
      s.name AS suburb_name,
      sa.assignment_type,
      nw.id AS organization_id,
      nw.name AS organization_name
    FROM public.security_assignments sa
    JOIN my_companies c ON c.id = sa.security_company_id
    JOIN public.suburbs s ON s.id = sa.suburb_id
    LEFT JOIN public.organizations nw
      ON nw.primary_suburb_id = s.id
     AND nw.type = 'nw_group'
     AND coalesce(nw.status, '') <> 'suspended'
    WHERE sa.active = true
  )
  SELECT DISTINCT
    suburb_id,
    suburb_name,
    assignment_type,
    organization_id,
    organization_name
  FROM explicit
  WHERE public.security_partner_can_view()
  ORDER BY organization_name NULLS LAST, suburb_name, organization_id;
$$;

REVOKE ALL ON FUNCTION public.security_partner_coverage_areas() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.security_partner_coverage_areas() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.security_partner_assigned_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT DISTINCT organization_id
  FROM public.security_partner_coverage_areas()
  WHERE organization_id IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.security_partner_assigned_org_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.security_partner_assigned_org_ids() TO authenticated, service_role;

-- =============================================================================
-- F45: criminal_profiles.created_by is pinned to the caller
-- =============================================================================
CREATE OR REPLACE FUNCTION public.trg_batch9_guard_criminal_created_by()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF coalesce(public.is_global_app_staff(), false)
     OR coalesce(public.is_platform_staff(), false) THEN
    RETURN NEW;
  END IF;

  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := auth.uid()::text;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.created_by::text IS DISTINCT FROM OLD.created_by::text THEN
      RAISE EXCEPTION 'forbidden: created_by cannot be changed';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_batch9_guard_criminal_created_by() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_batch9_guard_criminal_created_by() TO authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_batch9_guard_criminal_created_by ON public.criminal_profiles;
CREATE TRIGGER zzz_batch9_guard_criminal_created_by
  BEFORE INSERT OR UPDATE OF created_by
  ON public.criminal_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_batch9_guard_criminal_created_by();

-- =============================================================================
-- F66: City Hub post author fields are pinned
-- =============================================================================
CREATE OR REPLACE FUNCTION public.trg_batch9_guard_city_hub_post_author()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  is_global boolean;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  is_global := coalesce(public.is_global_app_staff(), false)
    OR coalesce(public.is_platform_staff(), false);

  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_by_user_id := auth.uid();
    IF NOT is_global
       AND (NEW.author_organization_id IS NULL
            OR NEW.author_organization_id NOT IN (SELECT public.current_org_ids())) THEN
      RAISE EXCEPTION 'forbidden: author organization is outside your organization';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NOT is_global AND NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
      RAISE EXCEPTION 'forbidden: created_by_user_id cannot be changed';
    END IF;
    IF NOT is_global
       AND (NEW.author_organization_id IS NULL
            OR NEW.author_organization_id NOT IN (SELECT public.current_org_ids())) THEN
      RAISE EXCEPTION 'forbidden: author organization is outside your organization';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_batch9_guard_city_hub_post_author() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_batch9_guard_city_hub_post_author() TO authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_batch9_guard_city_hub_post_author ON public.city_hub_posts;
CREATE TRIGGER zzz_batch9_guard_city_hub_post_author
  BEFORE INSERT OR UPDATE OF created_by_user_id, author_organization_id
  ON public.city_hub_posts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_batch9_guard_city_hub_post_author();

-- Tighten the RLS policies to match (latest definitions from
-- 20261123020000_retire_city_admin.sql / 20260815032000_city_hub_post_manage.sql,
-- city_admin already removed, with the created_by pin added).
DROP POLICY IF EXISTS city_hub_posts_insert ON public.city_hub_posts;
CREATE POLICY city_hub_posts_insert ON public.city_hub_posts
  FOR INSERT TO authenticated
  WITH CHECK (
    author_organization_id IS NOT NULL
    AND created_by_user_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.users cu
      WHERE cu.id = auth.uid()
        AND (
          public.is_global_app_staff()
          OR lower(trim(coalesce(cu.role::text, ''))) IN (
            'admin',
            'technical_support',
            'nw_admin',
            'security_admin'
          )
        )
    )
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR author_organization_id IN (SELECT public.current_org_ids())
    )
  );

DROP POLICY IF EXISTS city_hub_posts_update ON public.city_hub_posts;
CREATE POLICY city_hub_posts_update ON public.city_hub_posts
  FOR UPDATE TO authenticated
  USING (
    public.is_global_app_staff()
    OR public.is_platform_staff()
    OR (
      created_by_user_id = auth.uid()
      AND EXISTS (
        SELECT 1
        FROM public.users cu
        WHERE cu.id = auth.uid()
          AND lower(trim(coalesce(cu.role::text, ''))) = 'nw_admin'
      )
    )
  )
  WITH CHECK (
    author_organization_id IS NOT NULL
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR (
        created_by_user_id = auth.uid()
        AND EXISTS (
          SELECT 1
          FROM public.users cu
          WHERE cu.id = auth.uid()
            AND lower(trim(coalesce(cu.role::text, ''))) = 'nw_admin'
        )
      )
    )
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR author_organization_id IN (SELECT public.current_org_ids())
    )
  );

-- =============================================================================
-- F16: away rows cannot be stamped onto another watch
-- =============================================================================
DROP POLICY IF EXISTS resident_away_write_self ON public.resident_away_periods;
CREATE POLICY resident_away_write_self ON public.resident_away_periods
  FOR ALL TO authenticated
  USING (user_id::text = auth.uid()::text)
  WITH CHECK (
    user_id::text = auth.uid()::text
    AND organization_id IN (SELECT public.current_org_ids())
  );

-- =============================================================================
-- F28: residents cannot self-verify their security membership
-- =============================================================================
CREATE OR REPLACE FUNCTION public.trg_batch9_guard_security_membership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  can_verify boolean;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  can_verify := coalesce(public.is_global_app_staff(), false)
    OR coalesce(public.is_platform_staff(), false)
    OR NEW.security_company_id IN (SELECT public.my_security_company_ids());

  IF can_verify THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.membership_status = 'verified'
       OR NEW.verified_at IS NOT NULL
       OR NEW.verified_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'forbidden: only security staff can verify a membership';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.membership_status IS DISTINCT FROM OLD.membership_status
       AND NEW.membership_status = 'verified' THEN
      RAISE EXCEPTION 'forbidden: only security staff can verify a membership';
    END IF;
    IF NEW.verified_at IS DISTINCT FROM OLD.verified_at
       OR NEW.verified_by_user_id IS DISTINCT FROM OLD.verified_by_user_id THEN
      RAISE EXCEPTION 'forbidden: only security staff can verify a membership';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_batch9_guard_security_membership() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_batch9_guard_security_membership() TO authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_batch9_guard_security_membership ON public.resident_security_memberships;
CREATE TRIGGER zzz_batch9_guard_security_membership
  BEFORE INSERT OR UPDATE OF membership_status, verified_at, verified_by_user_id
  ON public.resident_security_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_batch9_guard_security_membership();

-- =============================================================================
-- F27: hotspot camera checks are staff-of-the-area writes only
-- =============================================================================
ALTER TABLE public.hotspot_camera_checks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hotspot_camera_checks_insert_own ON public.hotspot_camera_checks;
DROP POLICY IF EXISTS hotspot_camera_checks_insert_staff ON public.hotspot_camera_checks;
CREATE POLICY hotspot_camera_checks_insert_staff ON public.hotspot_camera_checks
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_hotspot_staff()
    AND created_by::text = auth.uid()::text
    AND EXISTS (
      SELECT 1
      FROM public.camera_spots c
      WHERE c.id = hotspot_camera_checks.camera_spot_id
        AND public.camera_spot_readable(c.organization_id)
    )
  );

DROP POLICY IF EXISTS hotspot_camera_checks_update_own ON public.hotspot_camera_checks;
DROP POLICY IF EXISTS hotspot_camera_checks_update_staff ON public.hotspot_camera_checks;
CREATE POLICY hotspot_camera_checks_update_staff ON public.hotspot_camera_checks
  FOR UPDATE TO authenticated
  USING (
    public.is_hotspot_staff()
    AND created_by::text = auth.uid()::text
    AND EXISTS (
      SELECT 1
      FROM public.camera_spots c
      WHERE c.id = hotspot_camera_checks.camera_spot_id
        AND public.camera_spot_readable(c.organization_id)
    )
  )
  WITH CHECK (
    public.is_hotspot_staff()
    AND created_by::text = auth.uid()::text
    AND EXISTS (
      SELECT 1
      FROM public.camera_spots c
      WHERE c.id = hotspot_camera_checks.camera_spot_id
        AND public.camera_spot_readable(c.organization_id)
    )
  );

DROP POLICY IF EXISTS hotspot_camera_checks_delete_own ON public.hotspot_camera_checks;
DROP POLICY IF EXISTS hotspot_camera_checks_delete_staff ON public.hotspot_camera_checks;
CREATE POLICY hotspot_camera_checks_delete_staff ON public.hotspot_camera_checks
  FOR DELETE TO authenticated
  USING (
    public.is_hotspot_staff()
    AND created_by::text = auth.uid()::text
    AND EXISTS (
      SELECT 1
      FROM public.camera_spots c
      WHERE c.id = hotspot_camera_checks.camera_spot_id
        AND public.camera_spot_readable(c.organization_id)
    )
  );

NOTIFY pgrst, 'reload schema';

-- 1) Verification ---------------------------------------------------------------
DO $verify$
DECLARE
  problems text := '';
  fn_def text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'resident_profiles'
                   AND t.tgname = 'zzz_batch9_guard_resident_verification' AND NOT t.tgisinternal) THEN
    problems := problems || 'F14 resident verification trigger missing; ';
  END IF;

  fn_def := pg_get_functiondef('public.security_partner_can_view()'::regprocedure);
  IF fn_def IS NULL OR fn_def NOT LIKE '%my_security_company_ids%' THEN
    problems := problems || 'F22 security_partner_can_view not gated on my_security_company_ids; ';
  END IF;

  fn_def := pg_get_functiondef('public.security_partner_coverage_areas()'::regprocedure);
  IF fn_def IS NULL OR fn_def NOT LIKE '%security_assignments%' THEN
    problems := problems || 'F22 coverage areas not based on security_assignments; ';
  END IF;
  IF fn_def LIKE '%default_city_id%' OR fn_def LIKE '%city_id IS NULL%'
     OR fn_def LIKE '%theescombe%' THEN
    problems := problems || 'F22 coverage areas still has a blanket fallback; ';
  END IF;

  fn_def := pg_get_functiondef('public.security_partner_assigned_org_ids()'::regprocedure);
  IF fn_def IS NULL OR fn_def LIKE '%default_city_id%' THEN
    problems := problems || 'F22 assigned org ids still has a blanket fallback; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'criminal_profiles'
                   AND t.tgname = 'zzz_batch9_guard_criminal_created_by' AND NOT t.tgisinternal) THEN
    problems := problems || 'F45 criminal created_by trigger missing; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'city_hub_posts'
                   AND t.tgname = 'zzz_batch9_guard_city_hub_post_author' AND NOT t.tgisinternal) THEN
    problems := problems || 'F66 city hub author trigger missing; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'city_hub_posts'
                 AND policyname = 'city_hub_posts_insert'
                 AND with_check LIKE '%created_by_user_id = auth.uid()%') THEN
    problems := problems || 'F66 city_hub_posts_insert missing created_by pin; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'resident_away_periods'
                 AND policyname = 'resident_away_write_self'
                 AND with_check LIKE '%current_org_ids%') THEN
    problems := problems || 'F16 resident_away_write_self missing organization check; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'resident_security_memberships'
                   AND t.tgname = 'zzz_batch9_guard_security_membership' AND NOT t.tgisinternal) THEN
    problems := problems || 'F28 security membership trigger missing; ';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hotspot_camera_checks'
             AND policyname IN ('hotspot_camera_checks_insert_own', 'hotspot_camera_checks_update_own',
                                'hotspot_camera_checks_delete_own')) THEN
    problems := problems || 'F27 old hotspot_camera_checks own-write policies still present; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hotspot_camera_checks'
                 AND policyname = 'hotspot_camera_checks_insert_staff'
                 AND with_check LIKE '%is_hotspot_staff%'
                 AND with_check LIKE '%camera_spot_readable%') THEN
    problems := problems || 'F27 hotspot camera check insert policy missing staff/area rule; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hotspot_camera_checks'
                 AND policyname = 'hotspot_camera_checks_update_staff'
                 AND qual LIKE '%is_hotspot_staff%'
                 AND with_check LIKE '%camera_spot_readable%') THEN
    problems := problems || 'F27 hotspot camera check update policy missing staff/area rule; ';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hotspot_camera_checks'
                 AND policyname = 'hotspot_camera_checks_delete_staff'
                 AND qual LIKE '%camera_spot_readable%') THEN
    problems := problems || 'F27 hotspot camera check delete policy missing staff/area rule; ';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'security_batch_9_profiles_and_partners verification failed: %', problems;
  END IF;

  RAISE NOTICE 'OK: security_batch_9_profiles_and_partners verified';
END
$verify$;

-- Avatars private-media step 1 of 2.
-- Additive and idempotent. Safe to apply while the avatars bucket is still
-- public: this file does NOT set storage.buckets.public = false, does not move
-- or delete any object, and existing public URLs keep working until the flip.
-- Apply 20261212170500_flip_avatars_bucket_private.sql only after the web /
-- Android clients that sign (web) or authenticated-fetch (widget) avatars and
-- upload <user_id>/<file> paths are deployed.
--
-- New uploads:  <user_id>/<file>
-- Legacy files: <userId>-<timestamp>.<ext> at the bucket root, referenced by
-- full public URLs in public.users.avatar_url. Legacy files stay readable
-- after the flip through the SECURITY DEFINER helpers below (owner prefix or
-- the referencing users.avatar_url row), so no storage object move is needed.

-- ---------------------------------------------------------------------------
-- Pre-check: prerequisites from earlier migrations must be present.
-- ---------------------------------------------------------------------------
DO $pre$
BEGIN
  IF to_regclass('storage.objects') IS NULL
     OR to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'avatars_private: prerequisite tables missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users'
      AND column_name = 'avatar_url'
  ) THEN
    RAISE EXCEPTION 'avatars_private: users.avatar_url column missing';
  END IF;

  IF to_regprocedure('public.current_org_ids()') IS NULL
     OR to_regprocedure('public.try_uuid(text)') IS NULL
     OR to_regprocedure('public.storage_reference_to_path(text, text)') IS NULL
     OR to_regprocedure('public.is_global_app_staff()') IS NULL
     OR to_regprocedure('public.is_platform_staff()') IS NULL THEN
    RAISE EXCEPTION 'avatars_private: prerequisite helper functions missing';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.storage_avatar_path_sane(p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_name IS NOT NULL
    AND btrim(p_name) <> ''
    AND left(p_name, 1) <> '/'
    AND position('..' IN p_name) = 0
    AND position(chr(92) IN p_name) = 0;
$$;

-- User the path structurally belongs to: <user_id>/... (new) or a legacy flat
-- <userId>-<timestamp>.<ext> name (uuid in the first 36 chars, '-' at 37).
CREATE OR REPLACE FUNCTION public.storage_avatar_path_owner(p_name text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_name IS NULL THEN NULL
    WHEN position('/' IN p_name) > 0
      THEN public.try_uuid(split_part(p_name, '/', 1))
    WHEN char_length(p_name) > 37 AND substring(p_name, 37, 1) = '-'
      THEN public.try_uuid(substring(p_name, 1, 36))
    ELSE NULL
  END;
$$;

-- Caller shares at least one organisation with p_user_id (active membership
-- on either side, or the user's home/active org in the caller's org set;
-- current_org_ids() already excludes suspended/pending caller rows).
CREATE OR REPLACE FUNCTION public.storage_shares_org_with_user(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_user_id IS NOT NULL
    AND auth.uid() IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.users u
        WHERE u.id = p_user_id
          AND (
            u.organization_id IN (SELECT public.current_org_ids())
            OR u.active_organization_id IN (SELECT public.current_org_ids())
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.organization_members om
        WHERE om.user_id = p_user_id
          AND om.status = 'active'
          AND om.organization_id IN (SELECT public.current_org_ids())
      )
    );
$$;

-- New-format writable path: lives under the caller's own <user_id>/ prefix
-- (or the legacy flat <userId>-... shape). The INSERT/UPDATE policies add the
-- owner_id = auth.uid() requirement on top of this structural check.
CREATE OR REPLACE FUNCTION public.storage_avatar_writable(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.storage_avatar_path_sane(p_name)
    AND auth.uid() IS NOT NULL
    AND public.storage_avatar_path_owner(p_name) = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.storage_avatar_readable(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.storage_avatar_path_sane(p_name)
    AND auth.uid() IS NOT NULL
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR public.storage_avatar_path_owner(p_name) = auth.uid()
      -- Shared-org read via the path owner (<user_id>/... or legacy <userId>-...).
      OR public.storage_shares_org_with_user(public.storage_avatar_path_owner(p_name))
      -- Shared-org read via the referencing users.avatar_url row (handles
      -- legacy full public URLs and bare paths, incl. shapes with no owner
      -- prefix).
      OR EXISTS (
        SELECT 1
        FROM public.users u
        WHERE public.storage_reference_to_path('avatars', u.avatar_url) = p_name
          AND public.storage_shares_org_with_user(u.id)
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.storage_avatar_deletable(p_name text, p_owner_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.storage_avatar_path_sane(p_name)
    AND auth.uid() IS NOT NULL
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR p_owner_id::text = auth.uid()::text
      OR public.storage_avatar_path_owner(p_name) = auth.uid()
    );
$$;

REVOKE ALL ON FUNCTION public.storage_avatar_path_sane(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_avatar_path_owner(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_shares_org_with_user(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_avatar_writable(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_avatar_readable(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_avatar_deletable(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.storage_avatar_path_sane(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_avatar_path_owner(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_shares_org_with_user(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_avatar_writable(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_avatar_readable(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_avatar_deletable(text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- storage.objects policies for avatars. Drop legacy public-read names first.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Avatars are publicly readable" ON storage.objects;
DROP POLICY IF EXISTS "avatars are publicly readable" ON storage.objects;
DROP POLICY IF EXISTS "avatars_public_read" ON storage.objects;
DROP POLICY IF EXISTS "avatars_select" ON storage.objects;
DROP POLICY IF EXISTS "avatars_authenticated_reads" ON storage.objects;
DROP POLICY IF EXISTS "avatars_authenticated_select" ON storage.objects;

DROP POLICY IF EXISTS "avatars_select_owner_or_org" ON storage.objects;
CREATE POLICY "avatars_select_owner_or_org"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'avatars'
    AND public.storage_avatar_readable(name)
  );

DROP POLICY IF EXISTS "avatars_insert_owner" ON storage.objects;
CREATE POLICY "avatars_insert_owner"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'avatars'
    AND owner_id::text = (SELECT auth.uid())::text
    AND public.storage_avatar_writable(name)
  );

DROP POLICY IF EXISTS "avatars_update_owner" ON storage.objects;
CREATE POLICY "avatars_update_owner"
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'avatars'
    AND owner_id::text = (SELECT auth.uid())::text
    AND public.storage_avatar_writable(name)
  )
  WITH CHECK (
    bucket_id = 'avatars'
    AND owner_id::text = (SELECT auth.uid())::text
    AND public.storage_avatar_writable(name)
  );

DROP POLICY IF EXISTS "avatars_delete_owner_or_staff" ON storage.objects;
CREATE POLICY "avatars_delete_owner_or_staff"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'avatars'
    AND public.storage_avatar_deletable(name, owner_id::text)
  );

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  v_policies int;
BEGIN
  SELECT count(*) INTO v_policies
  FROM pg_policies
  WHERE schemaname = 'storage'
    AND tablename = 'objects'
    AND policyname IN (
      'avatars_select_owner_or_org',
      'avatars_insert_owner',
      'avatars_update_owner',
      'avatars_delete_owner_or_staff'
    );

  IF v_policies <> 4 THEN
    RAISE EXCEPTION 'avatars_private: policies did not land (found % of 4)', v_policies;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'avatars_select_owner_or_org'
      AND qual ILIKE '%storage_avatar_readable%'
  ) THEN
    RAISE EXCEPTION 'avatars_private: SELECT policy does not call storage_avatar_readable';
  END IF;

  IF has_function_privilege('anon', 'public.storage_avatar_readable(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.storage_avatar_writable(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.storage_avatar_deletable(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'avatars_private: anon can execute an avatars helper';
  END IF;

  -- As the migration role (no signed-in user) every shape must refuse.
  IF public.storage_avatar_writable('a0000000-0000-4000-8000-000000000001/avatar.jpg') IS DISTINCT FROM false
     OR public.storage_avatar_writable('a0000000-0000-4000-8000-000000000001/../evil.jpg') IS DISTINCT FROM false
     OR public.storage_avatar_readable('a0000000-0000-4000-8000-000000000001/avatar.jpg') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'avatars_private: helper accepted a bad or unauthenticated path';
  END IF;
END
$verify$;

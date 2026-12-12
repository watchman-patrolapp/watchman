-- Chat media (patrol chat images and voice notes) private-media step 1 of 2.
-- Additive and idempotent. Safe to apply while the chat-media bucket is still
-- public: this file does NOT set storage.buckets.public = false, does not move
-- or delete any object, and existing public URLs keep working until the flip.
-- Apply 20261212160500_flip_chat_media_bucket_private.sql only after the web /
-- Android clients that sign chat-media URLs (and upload org-prefixed paths)
-- are deployed.
--
-- New uploads:  <org_id>/images/<file>  and  <org_id>/voice/<file>
-- Legacy files: images/<file>          and  voice/<file>
-- Legacy files stay readable after the flip through the SECURITY DEFINER
-- helper below, which checks the referencing chat_messages row, so no risky
-- storage object move is needed. There is no chat_rooms table in this schema;
-- chat_messages.organization_id + visibility carry the room/channel scope.
--
-- chat_messages columns relied on (verified against
-- 20260815053000_chat_visibility_channels.sql and
-- 20261212080000_security_batch_8_chat_channel_locks.sql):
--   media_url (text), organization_id (uuid), visibility ('patrol'|'resident'),
--   sender_id (compared as ::text against auth.uid()).

-- ---------------------------------------------------------------------------
-- Pre-check: prerequisites from earlier migrations must be present.
-- ---------------------------------------------------------------------------
DO $pre$
BEGIN
  IF to_regclass('storage.objects') IS NULL
     OR to_regclass('public.chat_messages') IS NULL THEN
    RAISE EXCEPTION 'chat_media_private: prerequisite tables missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name IN ('media_url', 'organization_id', 'visibility', 'sender_id')
    GROUP BY table_schema, table_name
    HAVING count(*) = 4
  ) THEN
    RAISE EXCEPTION 'chat_media_private: chat_messages columns missing';
  END IF;

  IF to_regprocedure('public.current_org_ids()') IS NULL
     OR to_regprocedure('public.try_uuid(text)') IS NULL
     OR to_regprocedure('public.storage_path_org_id(text)') IS NULL
     OR to_regprocedure('public.storage_reference_to_path(text, text)') IS NULL
     OR to_regprocedure('public.is_global_app_staff()') IS NULL
     OR to_regprocedure('public.is_platform_staff()') IS NULL
     OR to_regprocedure('public.is_chat_ops_member()') IS NULL
     OR to_regprocedure('public.can_moderate_resident_content(uuid)') IS NULL THEN
    RAISE EXCEPTION 'chat_media_private: prerequisite helper functions missing';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.storage_chat_media_path_sane(p_name text)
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

-- New-format writable path: <org_id>/(images|voice)/<file> inside a caller org
-- (or global/platform staff, as with security-branding writes).
CREATE OR REPLACE FUNCTION public.storage_chat_media_writable(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.storage_chat_media_path_sane(p_name)
    AND (
      (storage.foldername(p_name))[2] IN ('images', 'voice')
      AND public.storage_path_org_id(p_name) IS NOT NULL
      AND (
        public.storage_path_org_id(p_name) IN (SELECT public.current_org_ids())
        OR public.is_global_app_staff()
        OR public.is_platform_staff()
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.storage_chat_legacy_media_readable(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.chat_messages cm
    WHERE public.storage_reference_to_path('chat-media', cm.media_url) = p_name
      AND (
        cm.organization_id IN (SELECT public.current_org_ids())
        OR (cm.organization_id IS NULL AND public.is_chat_ops_member())
        OR (
          cm.organization_id IS NULL
          AND cm.sender_id::text = auth.uid()::text
        )
      )
      AND (
        coalesce(cm.visibility, 'patrol') = 'resident'
        OR public.is_chat_ops_member()
        OR cm.sender_id::text = auth.uid()::text
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.storage_chat_media_readable(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.storage_chat_media_path_sane(p_name)
    AND auth.uid() IS NOT NULL
    AND (
      -- Staff may read either path shape.
      (
        (public.is_global_app_staff() OR public.is_platform_staff())
        AND (
          (storage.foldername(p_name))[2] IN ('images', 'voice')
          OR (storage.foldername(p_name))[1] IN ('images', 'voice')
        )
      )
      -- New org-prefixed paths: active membership of that org
      -- (current_org_ids() already excludes suspended/pending rows).
      OR (
        (storage.foldername(p_name))[2] IN ('images', 'voice')
        AND public.storage_path_org_id(p_name) IS NOT NULL
        AND public.storage_path_org_id(p_name) IN (SELECT public.current_org_ids())
      )
      -- Legacy images/... and voice/... paths: readable when a visible
      -- chat_messages row in the caller's scope references the object.
      OR (
        (storage.foldername(p_name))[1] IN ('images', 'voice')
        AND public.storage_chat_legacy_media_readable(p_name)
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.storage_chat_media_deletable(p_name text, p_owner_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.storage_chat_media_path_sane(p_name)
    AND auth.uid() IS NOT NULL
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR p_owner_id::text = auth.uid()::text
      OR (
        (storage.foldername(p_name))[2] IN ('images', 'voice')
        AND public.storage_path_org_id(p_name) IS NOT NULL
        AND public.can_moderate_resident_content(public.storage_path_org_id(p_name))
      )
      OR EXISTS (
        SELECT 1
        FROM public.chat_messages cm
        WHERE public.storage_reference_to_path('chat-media', cm.media_url) = p_name
          AND cm.organization_id IS NOT NULL
          AND public.can_moderate_resident_content(cm.organization_id)
      )
    );
$$;

REVOKE ALL ON FUNCTION public.storage_chat_media_path_sane(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_chat_media_writable(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_chat_legacy_media_readable(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_chat_media_readable(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.storage_chat_media_deletable(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.storage_chat_media_path_sane(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_chat_media_writable(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_chat_legacy_media_readable(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_chat_media_readable(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_chat_media_deletable(text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- storage.objects policies for chat-media. Drop legacy public-read names first.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Chat media is publicly readable" ON storage.objects;
DROP POLICY IF EXISTS "chat_media_public_read" ON storage.objects;
DROP POLICY IF EXISTS "chat_media_select" ON storage.objects;
DROP POLICY IF EXISTS "chat_media_authenticated_reads" ON storage.objects;
DROP POLICY IF EXISTS "chat_media_authenticated_select" ON storage.objects;

DROP POLICY IF EXISTS "chat_media_select_org" ON storage.objects;
CREATE POLICY "chat_media_select_org"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'chat-media'
    AND public.storage_chat_media_readable(name)
  );

DROP POLICY IF EXISTS "chat_media_insert_org" ON storage.objects;
CREATE POLICY "chat_media_insert_org"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'chat-media'
    AND owner_id::text = (SELECT auth.uid())::text
    AND public.storage_chat_media_writable(name)
  );

DROP POLICY IF EXISTS "chat_media_update_owner" ON storage.objects;
CREATE POLICY "chat_media_update_owner"
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'chat-media'
    AND owner_id::text = (SELECT auth.uid())::text
    AND public.storage_chat_media_writable(name)
  )
  WITH CHECK (
    bucket_id = 'chat-media'
    AND owner_id::text = (SELECT auth.uid())::text
    AND public.storage_chat_media_writable(name)
  );

DROP POLICY IF EXISTS "chat_media_delete_owner_or_mod" ON storage.objects;
CREATE POLICY "chat_media_delete_owner_or_mod"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'chat-media'
    AND public.storage_chat_media_deletable(name, owner_id::text)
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
      'chat_media_select_org',
      'chat_media_insert_org',
      'chat_media_update_owner',
      'chat_media_delete_owner_or_mod'
    );

  IF v_policies <> 4 THEN
    RAISE EXCEPTION 'chat_media_private: policies did not land (found % of 4)', v_policies;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'chat_media_select_org'
      AND qual ILIKE '%storage_chat_media_readable%'
  ) THEN
    RAISE EXCEPTION 'chat_media_private: SELECT policy does not call storage_chat_media_readable';
  END IF;

  IF has_function_privilege('anon', 'public.storage_chat_media_readable(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.storage_chat_media_writable(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.storage_chat_media_deletable(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'chat_media_private: anon can execute a chat-media helper';
  END IF;

  -- As the migration role (no signed-in user) every shape must refuse.
  IF public.storage_chat_media_writable('11111111-1111-4111-8111-111111111111/images/x.jpg') IS DISTINCT FROM false
     OR public.storage_chat_media_writable('11111111-1111-4111-8111-111111111111/images/../x.jpg') IS DISTINCT FROM false
     OR public.storage_chat_media_readable('images/x.jpg') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'chat_media_private: helper accepted a bad or unauthenticated path';
  END IF;
END
$verify$;

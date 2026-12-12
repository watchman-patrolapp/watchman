-- FINAL avatars private step. Apply this last, after all of the following:
--   1. 20261212170000_avatars_private_rls.sql (owner/org-scoped RLS + legacy helper)
--   2. The web app that signs avatar URLs and uploads <user_id>/<file> paths
--      (platform/web/src/utils/privateMedia.js + Profile.jsx) is deployed,
--      including the Capacitor Android bundle built from it
--   3. Android 1.0.13 (versionCode 15) home-screen widget that fetches avatar
--      objects authenticated is live (AvatarCache.kt / SupabaseCarClient.kt)
--   4. delete-my-account / admin-delete-user Edge Functions with the updated
--      accountMediaPurge.ts (new + legacy avatar paths) are deployed
--
-- Until this file runs, avatars stays public and old public URLs still open.
-- After it runs, only a signed (web) or authenticated (widget) fetch works,
-- and anon cannot read avatars.

-- ---------------------------------------------------------------------------
-- Pre-check: refuse to flip unless step 1 landed.
-- ---------------------------------------------------------------------------
DO $pre$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'avatars_select_owner_or_org'
      AND qual ILIKE '%storage_avatar_readable%'
  ) THEN
    RAISE EXCEPTION 'avatars_flip: Migration A SELECT policy avatars_select_owner_or_org missing; apply 20261212170000_avatars_private_rls.sql first';
  END IF;

  IF to_regprocedure('public.storage_avatar_readable(text)') IS NULL THEN
    RAISE EXCEPTION 'avatars_flip: storage_avatar_readable missing; apply Migration A first';
  END IF;
END
$pre$;

UPDATE storage.buckets
SET public = false
WHERE id = 'avatars'
  AND public IS DISTINCT FROM false;

DO $verify$
DECLARE
  v_public int;
BEGIN
  SELECT count(*) INTO v_public
  FROM storage.buckets
  WHERE id = 'avatars'
    AND public IS TRUE;

  IF v_public <> 0 THEN
    RAISE EXCEPTION 'avatars_flip: avatars bucket is still public';
  END IF;
END
$verify$;

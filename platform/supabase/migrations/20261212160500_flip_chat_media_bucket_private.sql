-- FINAL chat-media private step. Apply this last, after all of the following:
--   1. 20261212160000_chat_media_private_rls.sql (org-scoped RLS + legacy helper)
--   2. The web app that signs chat-media URLs and uploads org-prefixed paths
--      (platform/web/src/chat/services/storageService.js +
--       platform/web/src/utils/privateMedia.js) is deployed, including the
--      Capacitor Android bundle built from it
--
-- Until this file runs, chat-media stays public and old public URLs still open.
-- After it runs, only a signed URL works, and anon cannot read chat media.

-- ---------------------------------------------------------------------------
-- Pre-check: refuse to flip unless step 1 landed.
-- ---------------------------------------------------------------------------
DO $pre$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname = 'chat_media_select_org'
      AND qual ILIKE '%storage_chat_media_readable%'
  ) THEN
    RAISE EXCEPTION 'chat_media_flip: Migration A SELECT policy chat_media_select_org missing; apply 20261212160000_chat_media_private_rls.sql first';
  END IF;

  IF to_regprocedure('public.storage_chat_media_readable(text)') IS NULL THEN
    RAISE EXCEPTION 'chat_media_flip: storage_chat_media_readable missing; apply Migration A first';
  END IF;
END
$pre$;

UPDATE storage.buckets
SET public = false
WHERE id = 'chat-media'
  AND public IS DISTINCT FROM false;

DO $verify$
DECLARE
  v_public int;
BEGIN
  SELECT count(*) INTO v_public
  FROM storage.buckets
  WHERE id = 'chat-media'
    AND public IS TRUE;

  IF v_public <> 0 THEN
    RAISE EXCEPTION 'chat_media_flip: chat-media bucket is still public';
  END IF;
END
$verify$;

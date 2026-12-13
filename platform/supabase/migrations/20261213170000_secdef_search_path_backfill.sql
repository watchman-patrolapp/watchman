-- P1-5 (Phase 1): SECURITY DEFINER `search_path` backfill.
--
-- Additive and idempotent. Safe to run more than once in the Supabase SQL
-- editor. Never edits any already-applied migration, and does not touch
-- realtime.messages in any way.
--
-- What this does: pin every public-schema SECURITY DEFINER function whose
-- stored `proconfig` does not already set `search_path` to
-- `public, pg_temp` or `public, extensions, pg_temp`, to
-- `SET search_path = public, pg_temp`, via ALTER FUNCTION ... SET.
-- (`pg_temp` last so a caller's temporary objects cannot shadow public
-- objects inside a definer-rights function.)
--
-- Inventory query (run manually before/after to see coverage):
--   SELECT n.nspname, p.proname,
--          pg_get_function_identity_arguments(p.oid) AS args,
--          cfg.search_path AS current_search_path
--   FROM pg_catalog.pg_proc p
--   JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
--   LEFT JOIN LATERAL (
--     SELECT substring(c FROM '^search_path=(.*)$') AS search_path
--     FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
--     WHERE c LIKE 'search_path=%'
--     LIMIT 1
--   ) cfg ON true
--   WHERE n.nspname = 'public'
--     AND p.prosecdef
--     AND COALESCE(replace(replace(lower(cfg.search_path), ' ', ''), '"', ''), '')
--         NOT IN ('public,pg_temp', 'public,extensions,pg_temp')
--   ORDER BY p.proname, args;
--
-- Explicitly excluded (never altered by the DO block below):
--   (a) Any function whose current search_path already includes
--       `extensions` (checked dynamically from proconfig, so this also
--       covers anything not listed here).
--   (b) Functions identified by inspecting existing migrations as
--       referencing extension objects UNQUALIFIED — these rely on
--       `extensions` being on their search_path (pg_trgm installed
--       WITH SCHEMA extensions), so pinning them to `public, pg_temp`
--       would break them. Static scan of the latest definition of each
--       function across all migrations in this repo found exactly:
--         - public.search_local_services     (similarity, word_similarity;
--                                             currently `public, extensions`)
--         - public.search_cities             (similarity;
--                                             currently `public, extensions, pg_temp`)
--         - public.suggest_suburbs           (similarity, word_similarity;
--                                             currently `public, extensions, pg_temp`)
--         - public.places_request_duplicates (similarity, word_similarity;
--                                             currently `public, extensions, pg_temp`)
--       The DO block additionally skips, defensively, any function whose
--       body text mentions those pg_trgm/pgcrypto helper names at all.
--   (c) public.request_suburb_or_watch — already pinned to
--       `public, extensions, pg_temp` in 20261126010000; listed here for
--       completeness as an extensions-search_path function (it does not
--       itself call the unqualified helpers above).
--   Note search_local_services is therefore left at `public, extensions`
--   (no pg_temp) by this backfill: tightening it to
--   `public, extensions, pg_temp` is a safe follow-up, but per the
--   exclusion rule above this migration does not alter any
--   extensions-search_path function.
--   SECURITY INVOKER helpers pinned to pg_catalog only
--   (public.place_name_key, public.places_clean_name) are out of scope:
--   the DO block only touches prosecdef rows.
--   pgcrypto callers in equipment migrations qualify every call with
--   `extensions.` (extensions.digest / extensions.gen_random_bytes), so
--   they are safe to pin to `public, pg_temp` and are covered below.
--
-- Coverage expected on the live DB (static last-definition scan of this
-- repo's migrations): ~440 public SECURITY DEFINER functions — 42 already
-- at `public, pg_temp`, 4 already at `public, extensions, pg_temp`, 1 at
-- `public, extensions` (search_local_services, excluded), and the rest
-- (~393) at `public` alone, which this migration ALTERs to
-- `public, pg_temp`. The DO block re-derives coverage from pg_proc at
-- runtime, so live-only/unset functions are handled the same way.
--
-- New migrations (>= 20261213170000) are held to this standard by
-- platform/supabase/tests/check_sql_hygiene.mjs (rule 3).

DO $$
DECLARE
  r record;
  v_altered integer := 0;
  v_skipped_extensions integer := 0;
BEGIN
  FOR r IN
    SELECT
      p.oid,
      p.proname,
      pg_get_function_identity_arguments(p.oid) AS args,
      COALESCE(cfg.search_path, '') AS current_search_path,
      replace(replace(lower(COALESCE(cfg.search_path, '')), ' ', ''), '"', '') AS normalized
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    LEFT JOIN LATERAL (
      SELECT substring(c FROM '^search_path=(.*)$') AS search_path
      FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
      WHERE c LIKE 'search_path=%'
      LIMIT 1
    ) cfg ON true
    WHERE n.nspname = 'public'
      AND p.prosecdef
    ORDER BY p.proname, args
  LOOP
    -- Already pinned to an approved target: idempotent no-op.
    IF r.normalized IN ('public,pg_temp', 'public,extensions,pg_temp') THEN
      CONTINUE;
    END IF;

    -- Exclusion (a): current search_path already includes extensions.
    IF r.normalized LIKE '%extensions%' THEN
      v_skipped_extensions := v_skipped_extensions + 1;
      CONTINUE;
    END IF;

    -- Exclusion (b): known unqualified-extension-object users (see header).
    IF r.proname IN (
      'search_local_services',
      'search_cities',
      'suggest_suburbs',
      'places_request_duplicates',
      'request_suburb_or_watch'
    ) THEN
      v_skipped_extensions := v_skipped_extensions + 1;
      CONTINUE;
    END IF;

    -- Defensive exclusion: body mentions pg_trgm/pgcrypto helper names.
    -- pg_proc.prosrc is checked via a lookup so overloads stay precise.
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc q
      WHERE q.oid = r.oid
        AND COALESCE(q.prosrc, '') ~* '(^|[^.\w"])(similarity|word_similarity|strict_word_similarity|gen_random_bytes|gen_salt|crypt|digest)\s*\('
    ) THEN
      v_skipped_extensions := v_skipped_extensions + 1;
      CONTINUE;
    END IF;

    EXECUTE format(
      'ALTER FUNCTION public.%I(%s) SET search_path = public, pg_temp',
      r.proname, r.args
    );
    v_altered := v_altered + 1;
  END LOOP;

  RAISE NOTICE 'secdef_search_path_backfill: altered % function(s), skipped % extensions-search_path function(s)',
    v_altered, v_skipped_extensions;
END $$;

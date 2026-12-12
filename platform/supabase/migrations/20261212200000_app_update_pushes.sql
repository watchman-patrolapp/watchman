-- 20261212200000_app_update_pushes.sql
--
-- Audit log for the notify-app-update Edge Function ("New Version Available"
-- FCM push). Rows are written ONLY by that function using service_role, for
-- live (non-dry-run) sends. Global app staff / platform staff may SELECT;
-- regular users, nw_admin and anon cannot read or write.
--
-- Additive and idempotent. Never touches realtime.messages.

DO $pre$
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'app_update_pushes: auth.users missing';
  END IF;
  IF to_regprocedure('public.is_global_app_staff()') IS NULL
     OR to_regprocedure('public.is_platform_staff()') IS NULL THEN
    RAISE EXCEPTION 'app_update_pushes: prerequisite staff helper functions missing';
  END IF;
END
$pre$;

CREATE TABLE IF NOT EXISTS public.app_update_pushes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  triggered_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  target_version_code integer NOT NULL CHECK (target_version_code > 0),
  version_name text NOT NULL CHECK (char_length(version_name) BETWEEN 1 AND 40),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 200),
  target_mode text NOT NULL DEFAULT 'outdated_only'
    CHECK (target_mode IN ('outdated_only', 'all_android')),
  recipient_count integer NOT NULL DEFAULT 0 CHECK (recipient_count >= 0),
  token_count integer NOT NULL DEFAULT 0 CHECK (token_count >= 0),
  sent_count integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  dry_run boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_update_pushes_version_created_idx
  ON public.app_update_pushes (target_version_code, created_at DESC);
CREATE INDEX IF NOT EXISTS app_update_pushes_created_idx
  ON public.app_update_pushes (created_at DESC);

ALTER TABLE public.app_update_pushes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.app_update_pushes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.app_update_pushes TO authenticated;
GRANT ALL ON public.app_update_pushes TO service_role;

DROP POLICY IF EXISTS "app_update_pushes_staff_select" ON public.app_update_pushes;
CREATE POLICY "app_update_pushes_staff_select"
  ON public.app_update_pushes
  FOR SELECT
  TO authenticated
  USING (
    coalesce(public.is_global_app_staff(), false)
    OR coalesce(public.is_platform_staff(), false)
  );

-- Cooldown helper for the admin UI / Edge Function: true when a live push for
-- the version was sent within the last hour. Defensive ::text casts on ids.
CREATE OR REPLACE FUNCTION public.app_update_push_in_cooldown(p_target_version_code integer)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.app_update_pushes
    WHERE target_version_code = p_target_version_code
      AND dry_run = false
      AND created_at >= now() - interval '1 hour'
      AND (coalesce(public.is_global_app_staff(), false)
           OR coalesce(public.is_platform_staff(), false))
  );
$$;

REVOKE ALL ON FUNCTION public.app_update_push_in_cooldown(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_update_push_in_cooldown(integer) TO authenticated, service_role;

COMMENT ON TABLE public.app_update_pushes IS
  'Audit log for notify-app-update FCM pushes; written by service_role only, staff-readable.';

NOTIFY pgrst, 'reload schema';

DO $verify$
DECLARE
  problems text := '';
BEGIN
  IF to_regclass('public.app_update_pushes') IS NULL THEN
    problems := problems || 'app_update_pushes missing; ';
  ELSE
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.app_update_pushes'::regclass) THEN
      problems := problems || 'RLS off on app_update_pushes; ';
    END IF;
    IF has_table_privilege('anon', 'public.app_update_pushes', 'SELECT')
       OR has_table_privilege('anon', 'public.app_update_pushes', 'INSERT') THEN
      problems := problems || 'anon can access app_update_pushes; ';
    END IF;
    IF has_table_privilege('authenticated', 'public.app_update_pushes', 'INSERT')
       OR has_table_privilege('authenticated', 'public.app_update_pushes', 'DELETE') THEN
      problems := problems || 'authenticated can write app_update_pushes; ';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                   AND tablename = 'app_update_pushes'
                   AND policyname = 'app_update_pushes_staff_select') THEN
      problems := problems || 'staff select policy missing; ';
    END IF;
  END IF;
  IF problems <> '' THEN
    RAISE EXCEPTION 'App update pushes: verification failed: %', problems;
  END IF;
  RAISE NOTICE 'App update pushes: OK';
END
$verify$;

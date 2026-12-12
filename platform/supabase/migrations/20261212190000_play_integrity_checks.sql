-- Google Play Integrity API attestation audit log.
-- Additive and idempotent. Rows are written ONLY by the verify-play-integrity
-- Edge Function using service_role. Regular users, nw_admin and anon can
-- neither read nor write this table; only global app staff / platform staff
-- (is_global_app_staff() OR is_platform_staff()) may SELECT it.

-- ---------------------------------------------------------------------------
-- Pre-check: prerequisites from earlier migrations must be present.
-- ---------------------------------------------------------------------------
DO $pre$
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'play_integrity_checks: auth.users missing';
  END IF;

  IF to_regprocedure('public.is_global_app_staff()') IS NULL
     OR to_regprocedure('public.is_platform_staff()') IS NULL THEN
    RAISE EXCEPTION 'play_integrity_checks: prerequisite staff helper functions missing';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- Audit table (service_role writes; global/platform staff read-only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.play_integrity_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  action text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('log_only', 'enforce')),
  passed boolean NOT NULL,
  reason text,
  app_verdict text,
  device_verdicts text[],
  account_verdict text,
  package_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Additive column guards for re-runs against a partially-created table.
ALTER TABLE public.play_integrity_checks
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS action text,
  ADD COLUMN IF NOT EXISTS mode text,
  ADD COLUMN IF NOT EXISTS passed boolean,
  ADD COLUMN IF NOT EXISTS reason text,
  ADD COLUMN IF NOT EXISTS app_verdict text,
  ADD COLUMN IF NOT EXISTS device_verdicts text[],
  ADD COLUMN IF NOT EXISTS account_verdict text,
  ADD COLUMN IF NOT EXISTS package_name text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS play_integrity_checks_user_created_idx
  ON public.play_integrity_checks (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS play_integrity_checks_created_idx
  ON public.play_integrity_checks (created_at DESC);

-- ---------------------------------------------------------------------------
-- RLS + grants: staff SELECT only; service_role (Edge Function) writes.
-- ---------------------------------------------------------------------------
ALTER TABLE public.play_integrity_checks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.play_integrity_checks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.play_integrity_checks TO authenticated;
GRANT ALL ON TABLE public.play_integrity_checks TO service_role;

DROP POLICY IF EXISTS "play_integrity_checks_staff_select" ON public.play_integrity_checks;
CREATE POLICY "play_integrity_checks_staff_select"
  ON public.play_integrity_checks
  FOR SELECT
  TO authenticated
  USING (
    public.is_global_app_staff()
    OR public.is_platform_staff()
  );

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  v_policies int;
BEGIN
  IF to_regclass('public.play_integrity_checks') IS NULL THEN
    RAISE EXCEPTION 'play_integrity_checks: table did not land';
  END IF;

  SELECT count(*) INTO v_policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'play_integrity_checks'
    AND policyname = 'play_integrity_checks_staff_select';

  IF v_policies <> 1 THEN
    RAISE EXCEPTION 'play_integrity_checks: staff SELECT policy missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'play_integrity_checks'
      AND policyname = 'play_integrity_checks_staff_select'
      AND qual ILIKE '%is_global_app_staff%'
      AND qual ILIKE '%is_platform_staff%'
  ) THEN
    RAISE EXCEPTION 'play_integrity_checks: policy does not require global/platform staff';
  END IF;

  IF has_table_privilege('anon', 'public.play_integrity_checks', 'SELECT')
     OR has_table_privilege('anon', 'public.play_integrity_checks', 'INSERT')
     OR has_table_privilege('anon', 'public.play_integrity_checks', 'UPDATE')
     OR has_table_privilege('anon', 'public.play_integrity_checks', 'DELETE') THEN
    RAISE EXCEPTION 'play_integrity_checks: anon must have no table privileges';
  END IF;

  IF has_table_privilege('authenticated', 'public.play_integrity_checks', 'INSERT')
     OR has_table_privilege('authenticated', 'public.play_integrity_checks', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.play_integrity_checks', 'DELETE') THEN
    RAISE EXCEPTION 'play_integrity_checks: authenticated must be SELECT-only';
  END IF;
END
$verify$;

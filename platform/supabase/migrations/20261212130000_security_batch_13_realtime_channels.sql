-- Security Batch 13 — realtime channel privacy & spoof protection (F35, F41)
-- Additive and idempotent. Safe to run more than once in the SQL editor.
-- Does not edit any historical migration.
--
-- F35: the emergency-chat typing indicator used one fixed public topic
--      ('emergency-chat-typing') with no private flag and no org scoping, and
--      trusted client-supplied userId/userName (incl. raw email). The web
--      client now joins 'emergency-chat-typing-<organizationId>' as a private
--      channel; these realtime.messages policies enforce org membership.
-- F41: trg_area_broadcast_visibility_signal sent on a public
--      'area-broadcasts-<orgId>' topic (private := false), so any authenticated
--      client could spoof a broadcast that hid/overwrote notices in the UI.
--      The trigger now sends privately, authenticated clients may only read
--      (never insert on) area-broadcast topics, and the web client treats the
--      signal as an invalidation for an authoritative list_area_broadcasts
--      refetch instead of trusting payload headline/body/hidden_at.
--
-- Live-DB note: user comparisons against auth.uid() use ::text casts because
-- some legacy columns are text while auth.uid() returns uuid.

-- ---------------------------------------------------------------------------
-- Pre-check: prerequisites from earlier migrations must be present.
-- realtime.messages is checked cleanly below (skipped with a notice when the
-- realtime schema is absent, e.g. a minimal local/PGlite database).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.area_broadcasts') IS NULL THEN
    RAISE EXCEPTION 'security_batch_13: prerequisite area_broadcasts table missing';
  END IF;

  IF to_regprocedure('public.current_org_ids()') IS NULL THEN
    RAISE EXCEPTION 'security_batch_13: prerequisite current_org_ids() missing';
  END IF;

  IF to_regprocedure('public.is_global_app_staff()') IS NULL
     OR to_regprocedure('public.is_platform_staff()') IS NULL THEN
    RAISE EXCEPTION 'security_batch_13: prerequisite staff helper functions missing';
  END IF;

  IF to_regclass('public.organization_members') IS NULL THEN
    RAISE EXCEPTION 'security_batch_13: prerequisite organization_members table missing';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Topic helpers. Topics are '<prefix>-<organization uuid>'.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.batch13_realtime_topic_organization_id(p_topic text)
RETURNS uuid
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_suffix text;
BEGIN
  IF p_topic IS NULL THEN
    RETURN NULL;
  END IF;
  IF left(p_topic, length('emergency-chat-typing-')) = 'emergency-chat-typing-' THEN
    v_suffix := substr(p_topic, length('emergency-chat-typing-') + 1);
  ELSIF left(p_topic, length('area-broadcasts-')) = 'area-broadcasts-' THEN
    v_suffix := substr(p_topic, length('area-broadcasts-') + 1);
  ELSE
    RETURN NULL;
  END IF;
  BEGIN
    RETURN nullif(trim(v_suffix), '')::uuid;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN NULL;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION public.batch13_is_realtime_topic(p_topic text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT p_topic IS NOT NULL
    AND public.batch13_realtime_topic_organization_id(p_topic) IS NOT NULL;
$$;

-- Active org membership only: current_org_ids() (working org + active
-- organization_members + legacy users.organization_id) or an explicit active
-- organization_members row. Global/platform staff are included so they can
-- moderate notices in the org they are currently working in.
CREATE OR REPLACE FUNCTION public.batch13_can_access_realtime_topic(p_topic text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      WHERE public.batch13_realtime_topic_organization_id(p_topic) IN (
              SELECT public.current_org_ids()
            )
         OR EXISTS (
              SELECT 1
              FROM public.organization_members om
              WHERE om.user_id::text = auth.uid()::text
                AND om.organization_id = public.batch13_realtime_topic_organization_id(p_topic)
                AND om.status = 'active'
            )
         OR public.is_global_app_staff()
         OR public.is_platform_staff()
    );
$$;

REVOKE ALL ON FUNCTION public.batch13_realtime_topic_organization_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.batch13_realtime_topic_organization_id(text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.batch13_is_realtime_topic(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.batch13_is_realtime_topic(text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.batch13_can_access_realtime_topic(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.batch13_can_access_realtime_topic(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- F41: visibility signal is private. Only id/org/timestamps are sent (never
-- headline/body); the 4th realtime.send argument is now true. The web client
-- treats this purely as an invalidation signal and refetches via
-- list_area_broadcasts.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_area_broadcast_visibility_signal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  BEGIN
    PERFORM realtime.send(
      jsonb_build_object(
        'id', NEW.id,
        'organization_id', NEW.organization_id,
        'hidden_at', NEW.hidden_at,
        'edited_at', NEW.edited_at
      ),
      'UPDATE',
      'area-broadcasts-' || NEW.organization_id::text,
      true
    );
  EXCEPTION
    WHEN OTHERS THEN
      RAISE WARNING 'area broadcast visibility signal skipped: %', SQLERRM;
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS area_broadcasts_visibility_signal ON public.area_broadcasts;
CREATE TRIGGER area_broadcasts_visibility_signal
  AFTER UPDATE ON public.area_broadcasts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_area_broadcast_visibility_signal();

REVOKE ALL ON FUNCTION public.trg_area_broadcast_visibility_signal() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trg_area_broadcast_visibility_signal() TO service_role;

-- ---------------------------------------------------------------------------
-- realtime.messages RLS (F35 + F41).
-- Permissive: typing SELECT/INSERT and area SELECT for active org members.
-- Restrictive guards AND on top of any pre-existing permissive policies, so a
-- legacy broad policy cannot reopen cross-org reads, typing writes, or
-- client broadcasts on area-broadcast topics (server-side realtime.send from
-- the trigger / DB bypasses these as table owner / service_role).
-- Topics are evaluated via realtime.topic() when that helper exists (live
-- Supabase), falling back to the topic column.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_has_topic_fn boolean := to_regprocedure('realtime.topic()') IS NOT NULL;
  v_ref text;
BEGIN
  IF to_regclass('realtime.messages') IS NULL THEN
    RAISE NOTICE 'security_batch_13: realtime.messages not present, skipping realtime RLS';
    RETURN;
  END IF;

  v_ref := CASE WHEN v_has_topic_fn THEN 'realtime.topic()' ELSE 'topic' END;

  -- On hosted Supabase realtime.messages is owned by supabase_realtime_admin
  -- and already has RLS enabled, so ALTER TABLE ... ENABLE ROW LEVEL SECURITY
  -- fails with 42501 there; it is therefore not attempted here.
  EXECUTE 'GRANT SELECT, INSERT ON TABLE realtime.messages TO authenticated';

  -- Permissive policies.
  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_typing_select ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_typing_select ON realtime.messages
       FOR SELECT TO authenticated
       USING (left(%s, length(%L)) = %L AND public.batch13_can_access_realtime_topic(%s))',
    v_ref, 'emergency-chat-typing-', 'emergency-chat-typing-', v_ref);

  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_typing_insert ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_typing_insert ON realtime.messages
       FOR INSERT TO authenticated
       WITH CHECK (left(%s, length(%L)) = %L AND public.batch13_can_access_realtime_topic(%s))',
    v_ref, 'emergency-chat-typing-', 'emergency-chat-typing-', v_ref);

  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_area_select ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_area_select ON realtime.messages
       FOR SELECT TO authenticated
       USING (left(%s, length(%L)) = %L AND public.batch13_can_access_realtime_topic(%s))',
    v_ref, 'area-broadcasts-', 'area-broadcasts-', v_ref);

  -- No permissive INSERT policy for area-broadcasts-*: authenticated clients
  -- must never broadcast on that topic. Only server-side sends may.

  -- Restrictive guards (defense against any older broad permissive policy).
  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_select_guard ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_select_guard ON realtime.messages
       AS RESTRICTIVE FOR SELECT TO authenticated
       USING (NOT public.batch13_is_realtime_topic(%s) OR public.batch13_can_access_realtime_topic(%s))',
    v_ref, v_ref);

  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_insert_guard ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_insert_guard ON realtime.messages
       AS RESTRICTIVE FOR INSERT TO authenticated
       WITH CHECK (
         NOT public.batch13_is_realtime_topic(%s)
         OR (
           left(%s, length(%L)) = %L
           AND public.batch13_can_access_realtime_topic(%s)
         )
       )',
    v_ref, v_ref, 'emergency-chat-typing-', 'emergency-chat-typing-', v_ref);

  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_update_guard ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_update_guard ON realtime.messages
       AS RESTRICTIVE FOR UPDATE TO authenticated
       USING (NOT public.batch13_is_realtime_topic(%s))
       WITH CHECK (NOT public.batch13_is_realtime_topic(%s))',
    v_ref, v_ref);

  EXECUTE 'DROP POLICY IF EXISTS batch13_realtime_delete_guard ON realtime.messages';
  EXECUTE format(
    'CREATE POLICY batch13_realtime_delete_guard ON realtime.messages
       AS RESTRICTIVE FOR DELETE TO authenticated
       USING (NOT public.batch13_is_realtime_topic(%s))',
    v_ref);
END $$;

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_def text;
BEGIN
  IF to_regprocedure('public.batch13_can_access_realtime_topic(text)') IS NULL THEN
    RAISE EXCEPTION 'security_batch_13: batch13_can_access_realtime_topic missing';
  END IF;

  SELECT pg_get_functiondef('public.trg_area_broadcast_visibility_signal()'::regprocedure)
    INTO v_def;
  IF v_def IS NULL OR v_def NOT LIKE '%area-broadcasts-%' OR v_def NOT LIKE '%true%' THEN
    RAISE EXCEPTION 'security_batch_13: visibility signal is not private';
  END IF;

  IF to_regclass('realtime.messages') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'realtime' AND tablename = 'messages'
        AND policyname IN ('batch13_realtime_typing_select', 'batch13_realtime_typing_insert', 'batch13_realtime_area_select')
      GROUP BY schemaname, tablename
      HAVING count(*) = 3
    ) THEN
      RAISE EXCEPTION 'security_batch_13: realtime permissive policies missing';
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'realtime' AND tablename = 'messages'
        AND cmd = 'INSERT' AND permissive = 'PERMISSIVE'
        AND policyname LIKE 'batch13_realtime_area%'
    ) THEN
      RAISE EXCEPTION 'security_batch_13: clients must not insert on area-broadcast topics';
    END IF;
  END IF;

  RAISE NOTICE 'OK: security_batch_13_realtime_channels verified';
END $$;

NOTIFY pgrst, 'reload schema';

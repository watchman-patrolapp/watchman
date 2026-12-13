-- =============================================================================
-- 20261213150000_resident_send_sos.sql
-- Phase 0 / P0-3: atomic web SOS RPC with dedupe (`resident_send_sos`).
-- Additive and idempotent: safe to re-run. Nothing is dropped, and no
-- already-applied migration file is edited.
--
-- Replaces the web client's 3-write SOS sequence (insert incident, insert
-- sos_alerts row with a compensating incident delete on failure, then post
-- the patrol chat row) with a single SECURITY DEFINER RPC so the incident,
-- alert and critical patrol chat message are written in ONE transaction:
-- a failure anywhere rolls the whole SOS back instead of leaving an orphan
-- incident behind.
--
--   * Reporter/resident is pinned to auth.uid() (defensive ::text casts,
--     per the live-DB note in Security Batch 8); the client never supplies
--     a user id or an organisation id.
--   * Organisation comes from car_working_org(auth.uid()) intersected with
--     current_org_ids() -- the same guarantee as widget_send_resident_sos
--     (20261113010000_home_widgets.sql): cross-org or non-member callers get
--     a clean {status:'no_org'} and signed-out callers {status:'signed_out'}.
--   * Dedupe, checked before any insert:
--       - same (resident_id, p_client_id) already sent -> 'already_sent'
--         (the unique index below is the backstop), and
--       - an unresolved alert for this resident in the last 2 minutes ->
--         'already_sent' (mirrors widget_send_resident_sos).
--     Retries of an offline-queued SOS therefore replay 100% idempotently
--     when they preserve p_client_id.
--   * The critical patrol chat row mirrors post_sos_chat_message semantics
--     (Batch 8): sender is always the caller, visibility 'patrol',
--     is_critical true, 24-hour expiry, client_message_id = p_client_id.
--
-- Apply in the Supabase SQL editor.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Additive columns / index the RPC relies on (all IF NOT EXISTS).
-- ---------------------------------------------------------------------------
ALTER TABLE public.sos_alerts
  ADD COLUMN IF NOT EXISTS client_id text,
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS sos_alerts_resident_client_id_uidx
  ON public.sos_alerts (resident_id, client_id)
  WHERE client_id IS NOT NULL;

-- Incident GPS columns (added by the Android Auto migration; additive here
-- so the RPC also compiles on a schema that has not picked them up yet).
ALTER TABLE public.incidents
  ADD COLUMN IF NOT EXISTS latitude double precision,
  ADD COLUMN IF NOT EXISTS longitude double precision,
  ADD COLUMN IF NOT EXISTS location_accuracy double precision,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz;

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS client_message_id text;

-- ---------------------------------------------------------------------------
-- resident_send_sos: one atomic SOS (incident + alert + critical chat row).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resident_send_sos(
  p_lat double precision DEFAULT NULL,
  p_lng double precision DEFAULT NULL,
  p_accuracy double precision DEFAULT NULL,
  p_text text DEFAULT NULL,
  p_client_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_org uuid;
  v_name text;
  v_home_address text;
  v_has_fix boolean;
  v_client_id text := nullif(left(coalesce(trim(p_client_id), ''), 200), '');
  v_incident_id uuid;
  v_alert_id uuid;
  v_chat_id uuid;
  v_existing record;
  v_text text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('status', 'signed_out');
  END IF;

  v_org := public.car_working_org(v_uid);
  IF v_org IS NULL OR v_org NOT IN (SELECT public.current_org_ids()) THEN
    RETURN jsonb_build_object('status', 'no_org');
  END IF;

  -- Serialise concurrent sends from the same resident so the dedupe checks
  -- below cannot race into two alerts.
  PERFORM pg_advisory_xact_lock(hashtext('resident_send_sos:' || v_uid::text));

  -- Dedupe 1: this exact client gesture already sent (offline-queue replay
  -- and double-submits land here). No new rows are written.
  IF v_client_id IS NOT NULL THEN
    SELECT s.id, s.incident_id INTO v_existing
    FROM public.sos_alerts s
    WHERE s.resident_id::text = v_uid::text
      AND s.client_id = v_client_id
    ORDER BY s.created_at DESC NULLS LAST
    LIMIT 1;
    IF FOUND THEN
      SELECT cm.id INTO v_chat_id
      FROM public.chat_messages cm
      WHERE cm.sender_id::text = v_uid::text
        AND cm.client_message_id = v_client_id
      ORDER BY cm.created_at DESC NULLS LAST
      LIMIT 1;
      RETURN jsonb_build_object(
        'status', 'already_sent',
        'alert_id', v_existing.id,
        'sos_id', v_existing.id,
        'incident_id', v_existing.incident_id,
        'chat_message_id', v_chat_id,
        'chat', v_chat_id IS NOT NULL,
        'organization_id', v_org,
        'client_id', v_client_id
      );
    END IF;
  END IF;

  -- Dedupe 2: an active (unresolved) alert for this resident in the last
  -- 2 minutes -- same window as widget_send_resident_sos.
  SELECT s.id, s.incident_id INTO v_existing
  FROM public.sos_alerts s
  WHERE s.resident_id::text = v_uid::text
    AND s.resolved_at IS NULL
    AND s.created_at > now() - interval '2 minutes'
  ORDER BY s.created_at DESC NULLS LAST
  LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'already_sent',
      'alert_id', v_existing.id,
      'sos_id', v_existing.id,
      'incident_id', v_existing.incident_id,
      'organization_id', v_org,
      'client_id', v_client_id
    );
  END IF;

  v_has_fix := p_lat IS NOT NULL AND p_lng IS NOT NULL
    AND p_lat BETWEEN -90 AND 90 AND p_lng BETWEEN -180 AND 180;

  SELECT coalesce(nullif(trim(u.full_name), ''), 'A resident') INTO v_name
  FROM public.users u
  WHERE u.id::text = v_uid::text;
  v_name := coalesce(v_name, 'A resident');

  SELECT nullif(trim(rp.home_address), '') INTO v_home_address
  FROM public.resident_profiles rp
  WHERE rp.user_id::text = v_uid::text;

  v_text := coalesce(
    nullif(trim(p_text), ''),
    concat('SOS — ', v_name, ' needs help now.')
  );

  INSERT INTO public.incidents (
    type, status, title, description, submitted_by, submitted_by_name, reporter_id,
    location, incident_date, submitted_at, organization_id,
    latitude, longitude, location_accuracy
  ) VALUES (
    'SOS', 'approved', 'Resident SOS', left(v_text, 4000),
    v_uid, v_name, v_uid,
    CASE
      WHEN v_home_address IS NOT NULL THEN v_home_address
      WHEN v_has_fix THEN concat(p_lat, ', ', p_lng)
      ELSE 'Location unavailable'
    END,
    now(), now(), v_org,
    CASE WHEN v_has_fix THEN p_lat END,
    CASE WHEN v_has_fix THEN p_lng END,
    CASE WHEN v_has_fix AND p_accuracy IS NOT NULL THEN p_accuracy END
  )
  RETURNING id INTO v_incident_id;

  INSERT INTO public.sos_alerts (
    incident_id, resident_id, trigger_type, auto_location_accuracy,
    escalation_level, organization_id, client_id
  ) VALUES (
    v_incident_id, v_uid, 'hold',
    CASE WHEN v_has_fix AND p_accuracy IS NOT NULL THEN round(p_accuracy)::integer END,
    0, v_org, v_client_id
  )
  RETURNING id INTO v_alert_id;

  -- Critical patrol chat row (post_sos_chat_message semantics). Deliberately
  -- NOT wrapped in an exception block: if this insert fails the whole RPC
  -- transaction rolls back, so no orphan incident/alert can remain.
  INSERT INTO public.chat_messages (
    sender_id, sender_name, text, type, is_critical, visibility, expires_at,
    organization_id, location_lat, location_lng, location_address, client_message_id
  ) VALUES (
    v_uid, left(v_name, 200), left(v_text, 4000),
    CASE WHEN v_has_fix THEN 'location' ELSE 'text' END,
    true, 'patrol', now() + interval '24 hours', v_org,
    CASE WHEN v_has_fix THEN p_lat END,
    CASE WHEN v_has_fix THEN p_lng END,
    CASE WHEN v_has_fix THEN coalesce(v_home_address, 'Current GPS location') END,
    v_client_id
  )
  RETURNING id INTO v_chat_id;

  RETURN jsonb_build_object(
    'status', 'sent',
    'alert_id', v_alert_id,
    'sos_id', v_alert_id,
    'incident_id', v_incident_id,
    'chat_message_id', v_chat_id,
    'chat', true,
    'organization_id', v_org,
    'client_id', v_client_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resident_send_sos(double precision, double precision, double precision, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resident_send_sos(double precision, double precision, double precision, text, text) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Verification (idempotent).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  missing text := '';
  src text;
  v_sig text := 'public.resident_send_sos(double precision, double precision, double precision, text, text)';
BEGIN
  IF to_regprocedure(v_sig) IS NULL THEN
    missing := missing || 'resident_send_sos:missing ';
  ELSE
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)) THEN
      missing := missing || 'resident_send_sos:not_security_definer ';
    END IF;
    IF NOT has_function_privilege('authenticated', to_regprocedure(v_sig), 'EXECUTE') THEN
      missing := missing || 'resident_send_sos:no_authenticated_grant ';
    END IF;
    IF NOT has_function_privilege('service_role', to_regprocedure(v_sig), 'EXECUTE') THEN
      missing := missing || 'resident_send_sos:no_service_role_grant ';
    END IF;
    IF has_function_privilege('anon', to_regprocedure(v_sig), 'EXECUTE') THEN
      missing := missing || 'resident_send_sos:anon_can_execute ';
    END IF;
    src := pg_get_functiondef(to_regprocedure(v_sig));
    IF src NOT LIKE '%auth.uid()%' OR src NOT LIKE '%signed_out%' THEN
      missing := missing || 'resident_send_sos:auth_check ';
    END IF;
    IF src NOT LIKE '%car_working_org%' OR src NOT LIKE '%current_org_ids()%' THEN
      missing := missing || 'resident_send_sos:org_check ';
    END IF;
    IF src NOT LIKE '%already_sent%' OR src NOT LIKE '%resident_id::text = v_uid::text%' THEN
      missing := missing || 'resident_send_sos:dedupe ';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sos_alerts' AND column_name = 'client_id'
  ) THEN
    missing := missing || 'sos_alerts.client_id:missing ';
  END IF;

  IF to_regclass('public.sos_alerts_resident_client_id_uidx') IS NULL THEN
    missing := missing || 'sos_alerts_resident_client_id_uidx:missing ';
  END IF;

  IF missing <> '' THEN
    RAISE EXCEPTION 'verification failed: %', trim(missing);
  END IF;
  RAISE NOTICE 'verification ok: resident_send_sos';
END $$;

-- =============================================================================
-- 20261213120000_widget_no_resident_patrol_flag.sql
-- Phase 0 / P0-1 (Critical OPSEC fix): remove the resident patrol-presence
-- leak from widget_resident_snapshot().
--
-- Additive and idempotent: CREATE OR REPLACE only; nothing is dropped and
-- 20261113010000_home_widgets.sql is left untouched. The resident snapshot
-- no longer returns any patrol-presence flag and no longer queries the live
-- patrol roster at all — residents must never be able to learn whether a
-- patrol is currently active in their watch. org_name, first_name,
-- can_patrol, latest_alert and latest_notice are preserved unchanged.
-- widget_send_resident_sos is not touched by this migration.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.widget_resident_snapshot()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  uid uuid := auth.uid();
  v_org uuid;
  v_org_name text;
  v_first text;
  v_alert jsonb;
  v_notice jsonb;
BEGIN
  IF uid IS NULL THEN
    RETURN jsonb_build_object('status', 'signed_out');
  END IF;

  SELECT nullif(split_part(trim(coalesce(u.full_name, '')), ' ', 1), '')
  INTO v_first
  FROM public.users u WHERE u.id::text = uid::text;

  v_org := public.car_working_org(uid);
  IF v_org IS NULL OR v_org NOT IN (SELECT public.current_org_ids()) THEN
    RETURN jsonb_build_object(
      'status', 'no_org',
      'first_name', v_first,
      'can_patrol', public.car_can_patrol(uid)
    );
  END IF;

  SELECT o.name INTO v_org_name FROM public.organizations o WHERE o.id = v_org;

  -- Same rules as list_resident_neighbourhood_activity, limit 1, working org only.
  SELECT jsonb_build_object(
    'id', a.id,
    'title', a.incident_type,
    'street', a.street,
    'at', a.at,
    'is_sos', a.is_sos
  )
  INTO v_alert
  FROM (
    SELECT
      i.id,
      coalesce(nullif(trim(i.type), ''), nullif(trim(i.title), ''), 'Alert') AS incident_type,
      CASE
        WHEN upper(coalesce(i.type, '')) = 'SOS' THEN NULL
        WHEN coalesce(i.location, '') ~ '^-?[0-9]+(\.[0-9]+)?,\s*-?[0-9]+(\.[0-9]+)?' THEN NULL
        ELSE nullif(trim(i.location), '')
      END AS street,
      coalesce(i.submitted_at, i.incident_date) AS at,
      upper(coalesce(i.type, '')) = 'SOS' AS is_sos
    FROM public.incidents i
    JOIN public.users u ON u.id = i.reporter_id
    LEFT JOIN LATERAL (
      SELECT s.resolved_at
      FROM public.sos_alerts s
      WHERE s.incident_id = i.id
      ORDER BY s.created_at DESC NULLS LAST
      LIMIT 1
    ) sos ON true
    WHERE i.organization_id = v_org
      AND replace(lower(trim(u.role::text)), '-', '_') IN ('resident', 'user')
      AND (
        CASE
          WHEN upper(coalesce(i.type, '')) = 'SOS' THEN
            sos.resolved_at IS NULL
            OR sos.resolved_at >= now() - interval '15 minutes'
          ELSE
            coalesce(i.submitted_at, i.incident_date) >= now() - interval '10 hours'
        END
      )
    ORDER BY coalesce(i.submitted_at, i.incident_date) DESC NULLS LAST
    LIMIT 1
  ) a;

  -- Same rules as list_area_broadcasts, limit 1.
  SELECT jsonb_build_object(
    'id', b.id,
    'headline', coalesce(nullif(trim(b.headline), ''), 'Neighbourhood notice'),
    'at', b.created_at
  )
  INTO v_notice
  FROM public.area_broadcasts b
  WHERE b.organization_id = v_org
    AND b.created_at >= now() - interval '24 hours'
    AND b.hidden_at IS NULL
  ORDER BY b.created_at DESC
  LIMIT 1;

  RETURN jsonb_build_object(
    'status', 'ok',
    'org_name', v_org_name,
    'can_patrol', public.car_can_patrol(uid),
    'first_name', v_first,
    'latest_alert', v_alert,
    'latest_notice', v_notice
  );
END;
$$;

REVOKE ALL ON FUNCTION public.widget_resident_snapshot() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.widget_resident_snapshot() TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- Verification: the deployed definition must carry no patrol-presence flag
-- and no live-patrol-roster query, while keeping the resident fields.
DO $$
BEGIN
  IF pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) ILIKE '%patrol_active%' THEN
    RAISE EXCEPTION 'verification failed: widget_resident_snapshot still returns patrol_active';
  END IF;
  IF pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) ILIKE '%active_patrols%' THEN
    RAISE EXCEPTION 'verification failed: widget_resident_snapshot still queries active_patrols';
  END IF;
  IF pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) NOT ILIKE '%latest_alert%'
     OR pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) NOT ILIKE '%latest_notice%'
     OR pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) NOT ILIKE '%org_name%'
     OR pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) NOT ILIKE '%first_name%'
     OR pg_get_functiondef('public.widget_resident_snapshot()'::regprocedure) NOT ILIKE '%can_patrol%' THEN
    RAISE EXCEPTION 'verification failed: widget_resident_snapshot missing required resident keys';
  END IF;
  RAISE NOTICE 'verification ok: widget_resident_snapshot carries no resident patrol-presence flag';
END
$$;

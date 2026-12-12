-- Suburb-Scoped Moderator (extends P0a org_capability_grants, `resident_moderator` = "Moderator").
--
-- STRICT FAIL-CLOSED SUBURB RULE: a resident_moderator may act ONLY in suburbs with an
-- explicit row in org_capability_grant_suburbs for their active grant. No rows = no scope,
-- ever (never org-wide). nw_admin / active committee / global + platform staff remain
-- org-wide within their organisation (unchanged senior roles). No country/province/city
-- admin roles are introduced.
--
-- Committee appointment: active organization_members (status='active', member_role='committee')
-- may grant/revoke/list resident_moderator + resident_broadcaster only -- never
-- equipment_custodian, never nw_admin promotion (D1 + trg_users_privilege_guard untouched).
-- Bodies copied forward from their latest live definitions:
--   grant/revoke/list/can_manage        20261031010000_org_capability_grants.sql
--   post/hide/restore/list broadcasts   20261031050000_area_broadcast_moderators.sql
--   set_service_listing_status          20261112141500_local_services_fixes.sql
--   list/resolve_community_report       20261212140000_security_batch_14_final_guards.sql
--   verification helpers                20260815041000_resident_verification_vouch.sql
--     (+ list_pending_residents_for_vouch shape from 20261212060000 batch 6)
--
-- Purely additive + function replacements. Writes to the assignment table go through RPCs.
-- Run manually in the Supabase SQL editor (see POST-CHECKS at the bottom).

-- ---------------------------------------------------------------------------
-- 1) Suburb columns + unambiguous backfills
-- ---------------------------------------------------------------------------
ALTER TABLE public.area_broadcasts
  ADD COLUMN IF NOT EXISTS suburb_id uuid REFERENCES public.suburbs (id) ON DELETE SET NULL;
ALTER TABLE public.local_service_listings
  ADD COLUMN IF NOT EXISTS suburb_id uuid REFERENCES public.suburbs (id) ON DELETE SET NULL;
ALTER TABLE public.resident_profiles
  ADD COLUMN IF NOT EXISTS suburb_id uuid REFERENCES public.suburbs (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS area_broadcasts_org_suburb_idx
  ON public.area_broadcasts (organization_id, suburb_id);
CREATE INDEX IF NOT EXISTS local_service_listings_org_suburb_idx
  ON public.local_service_listings (organization_id, suburb_id);
CREATE INDEX IF NOT EXISTS resident_profiles_suburb_idx
  ON public.resident_profiles (suburb_id);

UPDATE public.area_broadcasts b
   SET suburb_id = o.primary_suburb_id
  FROM public.organizations o
 WHERE b.suburb_id IS NULL
   AND b.organization_id = o.id
   AND o.primary_suburb_id IS NOT NULL;

UPDATE public.local_service_listings l
   SET suburb_id = o.primary_suburb_id
  FROM public.organizations o
 WHERE l.suburb_id IS NULL
   AND l.organization_id = o.id
   AND o.primary_suburb_id IS NOT NULL;

UPDATE public.resident_profiles rp
   SET suburb_id = coalesce(u.home_suburb_id, o.primary_suburb_id)
  FROM public.users u
  LEFT JOIN public.organizations o ON o.id = u.organization_id
 WHERE rp.suburb_id IS NULL
   AND rp.user_id = u.id
   AND coalesce(u.home_suburb_id, o.primary_suburb_id) IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2) Suburb assignment table + RLS + validity trigger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.org_capability_grant_suburbs (
  grant_id uuid NOT NULL REFERENCES public.org_capability_grants (id) ON DELETE CASCADE,
  suburb_id uuid NOT NULL REFERENCES public.suburbs (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (grant_id, suburb_id)
);
CREATE INDEX IF NOT EXISTS org_capability_grant_suburbs_suburb_idx
  ON public.org_capability_grant_suburbs (suburb_id);

ALTER TABLE public.org_capability_grant_suburbs ENABLE ROW LEVEL SECURITY;

-- Active-suburb predicate shared by the trigger and every RPC in this file.
CREATE OR REPLACE FUNCTION public.org_suburb_is_active(p_org_id uuid, p_suburb_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL AND p_suburb_id IS NOT NULL AND (
    EXISTS (
      SELECT 1
      FROM public.organization_suburbs os
      JOIN public.suburbs s ON s.id = os.suburb_id
      WHERE os.organization_id = p_org_id
        AND os.suburb_id = p_suburb_id
        AND os.active
        AND coalesce(s.status, 'active') = 'active'
    )
    OR EXISTS (
      SELECT 1
      FROM public.organizations o
      JOIN public.suburbs s ON s.id = o.primary_suburb_id
      WHERE o.id = p_org_id
        AND o.primary_suburb_id = p_suburb_id
        AND coalesce(s.status, 'active') = 'active'
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.org_active_suburb_ids(p_org_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(array_agg(DISTINCT sid), '{}')
  FROM (
    SELECT os.suburb_id AS sid
    FROM public.organization_suburbs os
    JOIN public.suburbs s ON s.id = os.suburb_id
    WHERE os.organization_id = p_org_id AND os.active
      AND coalesce(s.status, 'active') = 'active'
    UNION
    SELECT o.primary_suburb_id AS sid
    FROM public.organizations o
    JOIN public.suburbs s ON s.id = o.primary_suburb_id
    WHERE o.id = p_org_id AND coalesce(s.status, 'active') = 'active'
      AND o.primary_suburb_id IS NOT NULL
  ) u(sid);
$$;

CREATE OR REPLACE FUNCTION public.trg_org_capability_grant_suburb_valid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_org_id uuid;
BEGIN
  SELECT g.organization_id INTO v_org_id
  FROM public.org_capability_grants g
  WHERE g.id = NEW.grant_id;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'grant not found';
  END IF;
  IF NOT public.org_suburb_is_active(v_org_id, NEW.suburb_id) THEN
    RAISE EXCEPTION 'suburb is not an active suburb of this neighbourhood';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS org_capability_grant_suburbs_valid ON public.org_capability_grant_suburbs;
CREATE TRIGGER org_capability_grant_suburbs_valid
  BEFORE INSERT OR UPDATE OF suburb_id ON public.org_capability_grant_suburbs
  FOR EACH ROW EXECUTE FUNCTION public.trg_org_capability_grant_suburb_valid();

DROP POLICY IF EXISTS org_capability_grant_suburbs_select ON public.org_capability_grant_suburbs;
CREATE POLICY org_capability_grant_suburbs_select ON public.org_capability_grant_suburbs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.org_capability_grants g
      WHERE g.id = grant_id
        AND (
          g.user_id::text = (SELECT auth.uid())::text
          OR public.can_manage_org_capabilities(g.organization_id)
        )
    )
  );

REVOKE ALL ON public.org_capability_grant_suburbs FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.org_capability_grant_suburbs FROM anon, authenticated;
GRANT SELECT ON public.org_capability_grant_suburbs TO authenticated;
GRANT ALL ON public.org_capability_grant_suburbs TO service_role;

-- Backfill: existing active moderators with no suburb rows get exactly one suburb
-- (scope_suburb_id, else their own suburb, else org primary / sole active suburb).
-- Grants that resolve to nothing stay row-less and therefore scope-less (fail closed).
DO $$
DECLARE
  g record;
  v_suburb uuid;
  v_candidates uuid[];
BEGIN
  FOR g IN
    SELECT gr.id, gr.organization_id, gr.user_id, gr.scope_suburb_id
    FROM public.org_capability_grants gr
    WHERE gr.capability = 'resident_moderator'
      AND gr.revoked_at IS NULL
      AND (gr.expires_at IS NULL OR gr.expires_at > now())
      AND NOT EXISTS (
        SELECT 1 FROM public.org_capability_grant_suburbs gs WHERE gs.grant_id = gr.id
      )
  LOOP
    v_candidates := ARRAY[
      g.scope_suburb_id,
      (SELECT coalesce(rp.suburb_id, u.home_suburb_id)
         FROM public.users u
         LEFT JOIN public.resident_profiles rp ON rp.user_id = u.id
        WHERE u.id = g.user_id),
      (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = g.organization_id)
    ];

    v_suburb := NULL;
    FOREACH v_suburb IN ARRAY v_candidates LOOP
      EXIT WHEN v_suburb IS NOT NULL AND public.org_suburb_is_active(g.organization_id, v_suburb);
      v_suburb := NULL;
    END LOOP;

    IF v_suburb IS NULL THEN
      v_candidates := public.org_active_suburb_ids(g.organization_id);
      IF coalesce(cardinality(v_candidates), 0) = 1 THEN
        v_suburb := v_candidates[1];
      END IF;
    END IF;

    IF v_suburb IS NOT NULL THEN
      INSERT INTO public.org_capability_grant_suburbs (grant_id, suburb_id)
      VALUES (g.id, v_suburb)
      ON CONFLICT (grant_id, suburb_id) DO NOTHING;
      UPDATE public.org_capability_grants
         SET scope_suburb_id = v_suburb
       WHERE id = g.id AND scope_suburb_id IS NULL;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3) Scope helpers
-- ---------------------------------------------------------------------------
-- Strict committee membership (appointers): organization_members only, never users.role alone.
CREATE OR REPLACE FUNCTION public.is_org_committee_member(p_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.organization_members om
      WHERE om.user_id::text = auth.uid()::text
        AND om.organization_id = p_org_id
        AND om.status = 'active'
        AND om.member_role = 'committee'
    );
$$;

CREATE OR REPLACE FUNCTION public.moderator_suburb_ids(p_org_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(array_agg(DISTINCT gs.suburb_id), '{}')
  FROM public.org_capability_grants g
  JOIN public.org_capability_grant_suburbs gs ON gs.grant_id = g.id
  WHERE g.user_id::text = auth.uid()::text
    AND g.organization_id = p_org_id
    AND g.capability = 'resident_moderator'
    AND g.revoked_at IS NULL
    AND (g.expires_at IS NULL OR g.expires_at > now());
$$;

CREATE OR REPLACE FUNCTION public.resident_suburb_for_org(p_user_id uuid, p_org_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(rp.suburb_id, u.home_suburb_id, o.primary_suburb_id)
  FROM public.users u
  LEFT JOIN public.resident_profiles rp ON rp.user_id = u.id
  LEFT JOIN public.organizations o ON o.id = p_org_id
  WHERE u.id = p_user_id;
$$;

-- THE fail-closed scope check. Moderators: true ONLY with a matching grant-suburb row.
CREATE OR REPLACE FUNCTION public.has_moderator_scope(p_org_id uuid, p_suburb_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN false; END IF;
  IF public.is_global_app_staff() OR public.is_platform_staff() THEN RETURN true; END IF;
  IF p_org_id IS NULL THEN RETURN false; END IF;
  IF public.is_org_nw_admin(p_org_id) THEN RETURN true; END IF;
  -- Active committee: strict membership, plus the legacy users.role fallback
  -- (role + users.organization_id, only when no membership row exists for that org).
  IF EXISTS (
    SELECT 1 FROM public.organization_members om
    WHERE om.user_id::text = auth.uid()::text
      AND om.organization_id = p_org_id
      AND om.status = 'active'
      AND om.member_role = 'committee'
  ) THEN
    RETURN true;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.users cu
    WHERE cu.id::text = auth.uid()::text
      AND replace(lower(trim(cu.role::text)), '-', '_') = 'committee'
      AND cu.organization_id = p_org_id
      AND NOT EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.user_id::text = cu.id::text AND om.organization_id = p_org_id
      )
  ) THEN
    RETURN true;
  END IF;
  -- Resident moderator: fail closed without an explicit suburb row.
  IF p_suburb_id IS NULL THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT 1
    FROM public.org_capability_grants g
    JOIN public.org_capability_grant_suburbs gs ON gs.grant_id = g.id
    WHERE g.user_id::text = auth.uid()::text
      AND g.organization_id = p_org_id
      AND g.capability = 'resident_moderator'
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND gs.suburb_id = p_suburb_id
  );
END;
$$;

-- Content -> suburb resolver for reports (org primary is the unambiguous fallback).
CREATE OR REPLACE FUNCTION public.community_report_suburb(
  p_content_type text, p_content_id uuid, p_org_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_org_primary uuid := (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = p_org_id);
  v uuid;
BEGIN
  v := CASE p_content_type
    WHEN 'area_broadcast' THEN (
      SELECT coalesce(b.suburb_id, v_org_primary) FROM public.area_broadcasts b WHERE b.id = p_content_id
    )
    WHEN 'service_listing' THEN (
      SELECT coalesce(l.suburb_id, v_org_primary) FROM public.local_service_listings l WHERE l.id = p_content_id
    )
    WHEN 'service_review' THEN (
      SELECT coalesce(l.suburb_id, v_org_primary)
      FROM public.local_service_reviews r
      JOIN public.local_service_listings l ON l.id = r.listing_id
      WHERE r.id = p_content_id
    )
    WHEN 'city_hub_post' THEN (
      SELECT coalesce(
        CASE WHEN cardinality(pp.affected_suburb_ids) = 1 THEN pp.affected_suburb_ids[1] END,
        public.resident_suburb_for_org(pp.created_by_user_id, p_org_id),
        v_org_primary)
      FROM public.city_hub_posts pp WHERE pp.id = p_content_id
    )
    WHEN 'chat_message' THEN (
      SELECT coalesce(m.suburb_id, v_org_primary) FROM public.chat_messages m WHERE m.id = p_content_id
    )
    WHEN 'user_profile' THEN public.resident_suburb_for_org(p_content_id, p_org_id)
    ELSE v_org_primary
  END;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION public.service_review_suburb(p_review_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(l.suburb_id, o.primary_suburb_id)
  FROM public.local_service_reviews r
  JOIN public.local_service_listings l ON l.id = r.listing_id
  LEFT JOIN public.organizations o ON o.id = r.organization_id
  WHERE r.id = p_review_id;
$$;

-- My assigned moderator suburbs (Moderate tab header / pickers).
CREATE OR REPLACE FUNCTION public.get_my_moderator_suburbs()
RETURNS TABLE (organization_id uuid, suburb_id uuid, suburb_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT g.organization_id, gs.suburb_id, coalesce(s.name, '')
  FROM public.org_capability_grants g
  JOIN public.org_capability_grant_suburbs gs ON gs.grant_id = g.id
  LEFT JOIN public.suburbs s ON s.id = gs.suburb_id
  WHERE g.user_id::text = auth.uid()::text
    AND g.capability = 'resident_moderator'
    AND g.revoked_at IS NULL
    AND (g.expires_at IS NULL OR g.expires_at > now())
  ORDER BY s.name NULLS LAST, gs.suburb_id;
$$;

-- Active suburbs of the working org for the appointment drawer (managers only).
CREATE OR REPLACE FUNCTION public.list_my_org_suburbs()
RETURNS TABLE (suburb_id uuid, suburb_name text, is_primary boolean, organization_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH org AS (
    SELECT public.working_organization_id() AS id
  )
  SELECT u.sid, coalesce(s.name, ''), (u.sid = o2.primary_suburb_id), o.id
  FROM org o
  JOIN public.organizations o2 ON o2.id = o.id
  JOIN LATERAL (
    SELECT os.suburb_id AS sid FROM public.organization_suburbs os
     WHERE os.organization_id = o.id AND os.active
    UNION
    SELECT o2.primary_suburb_id AS sid WHERE o2.primary_suburb_id IS NOT NULL
  ) u ON true
  JOIN public.suburbs s ON s.id = u.sid AND coalesce(s.status, 'active') = 'active'
  WHERE o.id IS NOT NULL
    AND o.id IN (SELECT public.current_org_ids())
    AND public.can_manage_org_capabilities(o.id)
  ORDER BY (u.sid = o2.primary_suburb_id) DESC, s.name;
$$;

-- ---------------------------------------------------------------------------
-- 4) Appointers: nw_admin + active committee (capability-restricted)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.can_manage_org_capabilities(p_org_id uuid DEFAULT NULL)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    COALESCE(p_org_id, public.working_organization_id()) IN (SELECT public.current_org_ids())
    AND (
      public.is_global_app_staff()
      OR public.is_platform_staff()
      OR public.is_org_nw_admin(COALESCE(p_org_id, public.working_organization_id()))
      OR public.is_org_committee_member(COALESCE(p_org_id, public.working_organization_id()))
    ),
    false
  );
$$;

-- Capability-level gate: committee may manage broadcaster/moderator only, never equipment.
CREATE OR REPLACE FUNCTION public.can_manage_org_capability_for(p_org_id uuid, p_capability text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_org_id IS NULL OR p_org_id NOT IN (SELECT public.current_org_ids()) THEN RETURN false; END IF;
  IF public.is_global_app_staff() OR public.is_platform_staff()
     OR public.is_org_nw_admin(p_org_id) THEN
    RETURN true;
  END IF;
  IF public.is_org_committee_member(p_org_id)
     AND p_capability IN ('resident_broadcaster', 'resident_moderator') THEN
    RETURN true;
  END IF;
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.org_capability_appointer_role(p_org_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.is_global_app_staff() OR public.is_platform_staff() THEN RETURN 'platform_staff'; END IF;
  IF p_org_id IS NOT NULL AND public.is_org_nw_admin(p_org_id) THEN RETURN 'nw_admin'; END IF;
  IF p_org_id IS NOT NULL AND public.is_org_committee_member(p_org_id) THEN RETURN 'committee'; END IF;
  RETURN 'staff';
END;
$$;

-- Coarse org-level gate kept for existing RLS policies; item-level checks use has_moderator_scope.
CREATE OR REPLACE FUNCTION public.can_moderate_resident_content(p_org_id uuid DEFAULT NULL)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    COALESCE(p_org_id, public.working_organization_id()) IN (SELECT public.current_org_ids())
    AND (
      public.can_moderate_incidents()
      OR EXISTS (
        SELECT 1 FROM public.org_capability_grants g
        WHERE g.user_id::text = auth.uid()::text
          AND g.organization_id = COALESCE(p_org_id, public.working_organization_id())
          AND g.capability = 'resident_moderator'
          AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > now())
          AND EXISTS (
            SELECT 1 FROM public.org_capability_grant_suburbs gs WHERE gs.grant_id = g.id
          )
      )
    ),
    false
  );
$$;

DROP FUNCTION IF EXISTS public.grant_org_capability(uuid, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.grant_org_capability(uuid, text, text, text, timestamptz, uuid[]);
CREATE FUNCTION public.grant_org_capability(
  p_user_id uuid,
  p_capability text,
  p_title text DEFAULT NULL,
  p_note text DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL,
  p_suburb_ids uuid[] DEFAULT NULL
)
RETURNS public.org_capability_grants
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  org_id uuid := public.working_organization_id();
  target_role text;
  row_out public.org_capability_grants;
  v_suburbs uuid[] := NULL;
  v_org_suburbs uuid[];
  v_sid uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF org_id IS NULL THEN RAISE EXCEPTION 'no neighbourhood selected'; END IF;
  IF p_capability IS NULL OR p_capability NOT IN ('resident_broadcaster', 'resident_moderator', 'equipment_custodian') THEN
    RAISE EXCEPTION 'unknown capability';
  END IF;
  -- nw_admin / platform staff: all capabilities. Active committee: broadcaster + moderator only.
  IF NOT public.can_manage_org_capability_for(org_id, p_capability) THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF p_user_id IS NULL OR NOT public.user_in_org(p_user_id, org_id) THEN
    RAISE EXCEPTION 'user is not in this neighbourhood';
  END IF;
  IF p_expires_at IS NOT NULL AND p_expires_at <= now() THEN RAISE EXCEPTION 'expiry must be in the future'; END IF;

  -- Suburb resolution. STRICT: a moderator always ends up with >= 1 suburb row or no grant.
  IF coalesce(cardinality(p_suburb_ids), 0) > 0 THEN
    SELECT coalesce(array_agg(DISTINCT sid), '{}') INTO v_suburbs FROM unnest(p_suburb_ids) AS sid;
    FOREACH v_sid IN ARRAY v_suburbs LOOP
      IF NOT public.org_suburb_is_active(org_id, v_sid) THEN
        RAISE EXCEPTION 'invalid suburb for this neighbourhood';
      END IF;
    END LOOP;
  ELSIF p_capability = 'resident_moderator' THEN
    v_org_suburbs := public.org_active_suburb_ids(org_id);
    IF coalesce(cardinality(v_org_suburbs), 0) = 1 THEN
      v_suburbs := v_org_suburbs;
    ELSE
      RAISE EXCEPTION 'choose at least one suburb for this moderator';
    END IF;
  END IF;

  SELECT replace(lower(trim(u.role::text)), '-', '_') INTO target_role
  FROM public.users u WHERE u.id = p_user_id;

  IF p_capability IN ('resident_broadcaster', 'resident_moderator')
     AND coalesce(target_role, '') NOT IN ('resident', 'volunteer', 'patroller', 'investigator', 'committee', 'nw_admin') THEN
    RAISE EXCEPTION 'capability not allowed for this role';
  END IF;
  IF p_capability IN ('resident_broadcaster', 'resident_moderator')
     AND NOT public.is_verified_household(p_user_id) THEN
    RAISE EXCEPTION 'only verified households can hold this responsibility';
  END IF;
  IF p_capability = 'equipment_custodian'
     AND coalesce(target_role, '') NOT IN ('volunteer', 'patroller', 'investigator', 'committee', 'nw_admin') THEN
    RAISE EXCEPTION 'equipment custodian must be a watch member';
  END IF;

  INSERT INTO public.org_capability_grants (
    organization_id, user_id, capability, title, scope_suburb_id, note, granted_by, expires_at
  )
  VALUES (
    org_id, p_user_id, p_capability,
    nullif(trim(p_title), ''), v_suburbs[1], nullif(trim(p_note), ''), auth.uid(), p_expires_at
  )
  ON CONFLICT (organization_id, user_id, capability) WHERE revoked_at IS NULL
  DO UPDATE SET title = EXCLUDED.title, note = EXCLUDED.note, expires_at = EXCLUDED.expires_at,
                scope_suburb_id = coalesce(EXCLUDED.scope_suburb_id, public.org_capability_grants.scope_suburb_id)
  RETURNING * INTO row_out;

  IF v_suburbs IS NOT NULL AND coalesce(cardinality(v_suburbs), 0) > 0 THEN
    DELETE FROM public.org_capability_grant_suburbs WHERE grant_id = row_out.id;
    FOREACH v_sid IN ARRAY v_suburbs LOOP
      INSERT INTO public.org_capability_grant_suburbs (grant_id, suburb_id)
      VALUES (row_out.id, v_sid)
      ON CONFLICT (grant_id, suburb_id) DO NOTHING;
    END LOOP;
  END IF;

  PERFORM public.write_staff_activity(
    'capability_granted',
    jsonb_build_object('grant_id', row_out.id, 'target_user_id', p_user_id,
                       'capability', p_capability, 'title', row_out.title,
                       'appointer_role', public.org_capability_appointer_role(org_id),
                       'suburb_ids', coalesce(v_suburbs, '{}'::uuid[])),
    auth.uid(), org_id
  );

  PERFORM public.notify_app_user(
    p_user_id, 'capability',
    CASE p_capability
      WHEN 'resident_moderator' THEN 'You are now a resident moderator'
      WHEN 'resident_broadcaster' THEN 'You can now post neighbourhood notices'
      WHEN 'equipment_custodian' THEN 'You are now the equipment custodian'
      ELSE 'New responsibility assigned'
    END,
    coalesce(row_out.title, 'Assigned by your neighbourhood watch.'),
    CASE p_capability
      WHEN 'equipment_custodian' THEN '/equipment/admin'
      ELSE '/resident/moderate'
    END
  );

  RETURN row_out;
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_org_capability(p_grant_id uuid, p_reason text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  g public.org_capability_grants;
  v_appointer text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  SELECT * INTO g FROM public.org_capability_grants WHERE id = p_grant_id FOR UPDATE;
  IF g.id IS NULL OR g.revoked_at IS NOT NULL
     OR (g.user_id::text <> auth.uid()::text AND g.organization_id NOT IN (SELECT public.current_org_ids())) THEN
    RAISE EXCEPTION 'grant not found';
  END IF;
  IF g.user_id::text <> auth.uid()::text THEN
    -- Committee may revoke broadcaster/moderator only (never equipment_custodian).
    IF NOT public.can_manage_org_capability_for(g.organization_id, g.capability) THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    v_appointer := public.org_capability_appointer_role(g.organization_id);
  END IF;

  UPDATE public.org_capability_grants
  SET revoked_at = now(), revoked_by = auth.uid(), revoke_reason = nullif(trim(p_reason), '')
  WHERE id = p_grant_id;

  PERFORM public.write_staff_activity(
    'capability_revoked',
    jsonb_build_object('grant_id', g.id, 'target_user_id', g.user_id,
                       'capability', g.capability, 'reason', nullif(trim(p_reason), ''),
                       'appointer_role', coalesce(v_appointer, 'self'),
                       'suburb_ids', coalesce((
                         SELECT array_agg(gs.suburb_id) FROM public.org_capability_grant_suburbs gs
                         WHERE gs.grant_id = g.id
                       ), '{}'::uuid[])),
    auth.uid(), g.organization_id
  );
  IF g.user_id::text <> auth.uid()::text THEN
    PERFORM public.notify_app_user(g.user_id, 'capability', 'A responsibility was removed',
      coalesce(nullif(trim(p_reason), ''), 'Contact your NW admin for details.'), '/profile');
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.list_org_capability_grants(boolean);
CREATE FUNCTION public.list_org_capability_grants(p_include_revoked boolean DEFAULT false)
RETURNS TABLE (
  id uuid, user_id uuid, full_name text, street_label text, capability text, title text,
  granted_by_name text, granted_at timestamptz, expires_at timestamptz,
  revoked_at timestamptz, revoked_by_name text, revoke_reason text,
  suburb_ids uuid[], suburb_names text[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT g.id, g.user_id, u.full_name,
         public.resident_street_label(coalesce(nullif(trim(rp.home_address), ''), u.address)),
         g.capability, g.title, gb.full_name, g.granted_at, g.expires_at,
         g.revoked_at, rb.full_name, g.revoke_reason,
         coalesce(gsa.ids, '{}'::uuid[]), coalesce(gsa.names, '{}'::text[])
  FROM public.org_capability_grants g
  JOIN public.users u ON u.id = g.user_id
  LEFT JOIN public.resident_profiles rp ON rp.user_id = g.user_id
  LEFT JOIN public.users gb ON gb.id = g.granted_by
  LEFT JOIN public.users rb ON rb.id = g.revoked_by
  LEFT JOIN LATERAL (
    SELECT array_agg(gs.suburb_id) AS ids,
           array_agg(coalesce(s.name, '') ORDER BY s.name NULLS LAST) AS names
    FROM public.org_capability_grant_suburbs gs
    LEFT JOIN public.suburbs s ON s.id = gs.suburb_id
    WHERE gs.grant_id = g.id
  ) gsa ON true
  WHERE g.organization_id = public.working_organization_id()
    AND g.organization_id IN (SELECT public.current_org_ids())
    AND public.can_manage_org_capabilities(g.organization_id)
    AND (p_include_revoked OR g.revoked_at IS NULL)
  ORDER BY g.revoked_at NULLS FIRST, g.granted_at DESC;
$$;

-- ---------------------------------------------------------------------------
-- 5) Area broadcasts: suburb-scoped post / hide / restore / lists
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.post_area_broadcast(text, text);
DROP FUNCTION IF EXISTS public.post_area_broadcast(text, text, uuid);
CREATE FUNCTION public.post_area_broadcast(p_headline text, p_body text, p_suburb_id uuid DEFAULT NULL)
RETURNS public.area_broadcasts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  org_id uuid;
  row_out public.area_broadcasts;
  cleaned_headline text;
  cleaned_body text;
  is_staff boolean;
  badge text := NULL;
  posted_today integer;
  resolved_suburb uuid := NULL;
  assigned uuid[];
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF NOT public.can_post_area_broadcast() THEN RAISE EXCEPTION 'forbidden'; END IF;

  cleaned_headline := trim(p_headline);
  cleaned_body := trim(p_body);
  IF cleaned_headline = '' THEN RAISE EXCEPTION 'headline is required'; END IF;
  IF char_length(cleaned_headline) > 120 THEN RAISE EXCEPTION 'headline is too long'; END IF;
  IF cleaned_body = '' THEN RAISE EXCEPTION 'message is required'; END IF;
  IF char_length(cleaned_body) > 4000 THEN RAISE EXCEPTION 'message is too long'; END IF;

  SELECT public.working_organization_id() INTO org_id;
  IF org_id IS NULL THEN
    SELECT o.id INTO org_id FROM public.organizations o
    WHERE o.id IN (SELECT public.current_org_ids()) ORDER BY o.name LIMIT 1;
  END IF;
  IF org_id IS NULL THEN RAISE EXCEPTION 'no neighbourhood selected'; END IF;

  is_staff := public.is_area_broadcast_staff()
    OR EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN ('admin', 'technical_support')
    );

  IF NOT is_staff THEN
    IF NOT public.has_org_capability('resident_broadcaster', org_id) THEN RAISE EXCEPTION 'forbidden'; END IF;
    badge := CASE
      WHEN public.has_org_capability('resident_moderator', org_id) THEN 'moderator'
      ELSE 'street_rep'
    END;
    IF badge = 'moderator' THEN
      -- STRICT: moderators post only into an assigned suburb (sole assignment is the default).
      assigned := public.moderator_suburb_ids(org_id);
      IF p_suburb_id IS NOT NULL THEN
        resolved_suburb := p_suburb_id;
      ELSIF coalesce(cardinality(assigned), 0) = 1 THEN
        resolved_suburb := assigned[1];
      ELSE
        RAISE EXCEPTION 'choose your suburb';
      END IF;
      IF NOT public.has_moderator_scope(org_id, resolved_suburb) THEN
        RAISE EXCEPTION 'outside your assigned suburb';
      END IF;
    ELSE
      resolved_suburb := coalesce(p_suburb_id,
        (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = org_id));
      IF p_suburb_id IS NOT NULL AND NOT public.org_suburb_is_active(org_id, p_suburb_id) THEN
        RAISE EXCEPTION 'invalid suburb for this neighbourhood';
      END IF;
    END IF;
    SELECT count(*) INTO posted_today
    FROM public.area_broadcasts
    WHERE author_id = auth.uid() AND created_at > now() - interval '24 hours';
    IF posted_today >= 3 THEN
      RAISE EXCEPTION 'daily notice limit reached (3 per 24 hours)';
    END IF;
  ELSE
    resolved_suburb := coalesce(p_suburb_id,
      (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = org_id));
    IF p_suburb_id IS NOT NULL AND NOT public.org_suburb_is_active(org_id, p_suburb_id) THEN
      RAISE EXCEPTION 'invalid suburb for this neighbourhood';
    END IF;
  END IF;

  INSERT INTO public.area_broadcasts (organization_id, author_id, headline, body, expires_at, author_badge, suburb_id)
  VALUES (org_id, auth.uid(), cleaned_headline, cleaned_body, now() + interval '24 hours', badge, resolved_suburb)
  RETURNING * INTO row_out;

  RETURN row_out;
END;
$$;

DROP FUNCTION IF EXISTS public.list_area_broadcasts(integer);
CREATE FUNCTION public.list_area_broadcasts(p_limit integer DEFAULT 8)
RETURNS TABLE (
  id uuid, headline text, body text, created_at timestamptz, expires_at timestamptz,
  author_name text, pinned_until timestamptz, activity_until timestamptz,
  edited_at timestamptz, author_id uuid, author_badge text,
  suburb_id uuid, suburb_name text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    b.id,
    coalesce(nullif(trim(b.headline), ''), 'Neighbourhood notice'),
    b.body, b.created_at, b.expires_at,
    coalesce(nullif(trim(u.full_name), ''), 'Neighbourhood watch'),
    b.created_at + interval '12 hours',
    b.created_at + interval '24 hours',
    b.edited_at, b.author_id, b.author_badge,
    b.suburb_id, coalesce(s.name, '')
  FROM public.area_broadcasts b
  LEFT JOIN public.users u ON u.id = b.author_id
  LEFT JOIN public.suburbs s ON s.id = b.suburb_id
  WHERE b.organization_id = public.working_organization_id()
    AND b.created_at >= now() - interval '24 hours'
    AND b.hidden_at IS NULL
  ORDER BY b.created_at DESC
  LIMIT GREATEST(1, LEAST(coalesce(p_limit, 8), 30));
$$;

DROP FUNCTION IF EXISTS public.list_hidden_area_broadcasts(integer);
CREATE FUNCTION public.list_hidden_area_broadcasts(p_limit integer DEFAULT 30)
RETURNS TABLE (
  id uuid, headline text, body text, created_at timestamptz, expires_at timestamptz,
  author_name text, pinned_until timestamptz, activity_until timestamptz,
  edited_at timestamptz, author_id uuid, hidden_at timestamptz,
  hidden_reason text, author_badge text, suburb_id uuid, suburb_name text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  is_staff boolean;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  is_staff := public.is_area_broadcast_staff();
  IF NOT (is_staff OR public.has_org_capability('resident_moderator')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  RETURN QUERY
  SELECT
    b.id,
    coalesce(nullif(trim(b.headline), ''), 'Neighbourhood notice'),
    b.body, b.created_at, b.expires_at,
    coalesce(nullif(trim(u.full_name), ''), 'Neighbourhood watch'),
    b.created_at + interval '12 hours',
    b.created_at + interval '24 hours',
    b.edited_at, b.author_id, b.hidden_at, b.hidden_reason, b.author_badge,
    b.suburb_id, coalesce(sn.name, '')
  FROM public.area_broadcasts b
  LEFT JOIN public.users u ON u.id = b.author_id
  LEFT JOIN public.suburbs sn ON sn.id = b.suburb_id
  LEFT JOIN public.organizations o ON o.id = b.organization_id
  WHERE b.organization_id = public.working_organization_id()
    AND b.hidden_at IS NOT NULL
    AND (is_staff OR (b.author_badge IS NOT NULL AND public.has_moderator_scope(
      b.organization_id, coalesce(b.suburb_id, o.primary_suburb_id))))
  ORDER BY b.hidden_at DESC
  LIMIT GREATEST(1, LEAST(coalesce(p_limit, 30), 30));
END;
$$;

CREATE OR REPLACE FUNCTION public.hide_area_broadcast(p_id uuid, p_reason text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  b public.area_broadcasts;
  cleaned_reason text;
  was_hidden boolean;
  is_staff boolean;
  via_capability boolean := false;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  SELECT * INTO b FROM public.area_broadcasts WHERE id = p_id FOR UPDATE;
  IF b.id IS NULL OR b.organization_id NOT IN (SELECT public.current_org_ids()) THEN
    RAISE EXCEPTION 'notice not found';
  END IF;

  is_staff := public.is_area_broadcast_staff();
  IF NOT (b.author_id::text = auth.uid()::text OR is_staff) THEN
    -- Capability path: capability-authored notices only (never staff notices), in-scope suburbs only.
    IF b.author_badge IS NOT NULL
       AND public.has_org_capability('resident_moderator', b.organization_id)
       AND public.has_moderator_scope(b.organization_id, coalesce(b.suburb_id,
           (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = b.organization_id))) THEN
      via_capability := true;
    ELSE
      RAISE EXCEPTION 'forbidden';
    END IF;
  END IF;

  cleaned_reason := nullif(trim(p_reason), '');
  IF cleaned_reason IS NOT NULL AND char_length(cleaned_reason) > 300 THEN
    RAISE EXCEPTION 'reason is too long';
  END IF;
  was_hidden := b.hidden_at IS NOT NULL;

  UPDATE public.area_broadcasts
  SET hidden_at = now(), hidden_by = auth.uid(), hidden_reason = cleaned_reason
  WHERE id = p_id;

  PERFORM public.write_staff_activity(
    'area_broadcast_hidden',
    jsonb_build_object(
      'broadcast_id', b.id,
      'headline', left(coalesce(b.headline, ''), 160),
      'reason', cleaned_reason,
      'author_badge', b.author_badge,
      'suburb_id', b.suburb_id
    ) || CASE WHEN via_capability
              THEN jsonb_build_object('capability', 'resident_moderator')
              ELSE '{}'::jsonb END,
    auth.uid(), b.organization_id
  );

  IF NOT was_hidden AND b.author_id IS NOT NULL AND b.author_id::text <> auth.uid()::text THEN
    PERFORM public.notify_app_user(
      b.author_id, 'moderation', 'Your notice was hidden',
      coalesce(cleaned_reason, nullif(trim(b.headline), '')), '/resident'
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_area_broadcast(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  b public.area_broadcasts;
  via_capability boolean := false;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  SELECT * INTO b FROM public.area_broadcasts WHERE id = p_id FOR UPDATE;
  IF b.id IS NULL OR b.organization_id NOT IN (SELECT public.current_org_ids()) THEN
    RAISE EXCEPTION 'notice not found';
  END IF;

  IF NOT public.is_area_broadcast_staff() THEN
    IF b.author_badge IS NOT NULL
       AND public.has_org_capability('resident_moderator', b.organization_id)
       AND public.has_moderator_scope(b.organization_id, coalesce(b.suburb_id,
           (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = b.organization_id))) THEN
      via_capability := true;
    ELSE
      RAISE EXCEPTION 'forbidden';
    END IF;
  END IF;
  IF b.hidden_at IS NULL THEN RETURN; END IF;

  UPDATE public.area_broadcasts
  SET hidden_at = NULL, hidden_by = NULL, hidden_reason = NULL
  WHERE id = p_id;

  PERFORM public.write_staff_activity(
    'area_broadcast_restored',
    jsonb_build_object('broadcast_id', b.id, 'suburb_id', b.suburb_id)
      || CASE WHEN via_capability
              THEN jsonb_build_object('capability', 'resident_moderator')
              ELSE '{}'::jsonb END,
    auth.uid(), b.organization_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_log_watch_staff_broadcast()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  actor_role text;
BEGIN
  SELECT replace(lower(trim(role::text)), '-', '_') INTO actor_role
  FROM public.users WHERE id = NEW.author_id;

  IF NOT public.is_watch_local_staff_role(actor_role) AND NEW.author_badge IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM public.write_staff_activity(
    'area_broadcast',
    jsonb_build_object(
      'broadcast_id', NEW.id,
      'headline', left(coalesce(NEW.headline, ''), 160),
      'body_preview', left(coalesce(NEW.body, ''), 200),
      'author_badge', NEW.author_badge,
      'suburb_id', NEW.suburb_id
    ) || CASE WHEN NEW.author_badge IS NOT NULL
              THEN jsonb_build_object('capability',
                     CASE NEW.author_badge WHEN 'moderator' THEN 'resident_moderator' ELSE 'resident_broadcaster' END)
              ELSE '{}'::jsonb END,
    NEW.author_id, NEW.organization_id
  );
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6) Local services + community reports: suburb-scoped moderation (soft-hide/restore)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_service_listing_status(
  p_id uuid, p_status text, p_reason text DEFAULT NULL
)
RETURNS public.local_service_listings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  listing public.local_service_listings;
  reason_text text := nullif(trim(p_reason), '');
  next_status text := lower(trim(p_status));
  is_owner boolean;
  is_mod boolean;
  is_staff_mod boolean;
  listing_suburb uuid;
  row_out public.local_service_listings;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  SELECT * INTO listing FROM public.local_service_listings WHERE id = p_id;
  IF listing.id IS NULL OR listing.organization_id NOT IN (SELECT public.current_org_ids()) THEN
    RAISE EXCEPTION 'not found';
  END IF;
  is_owner := listing.owner_user_id::text = auth.uid()::text;
  listing_suburb := coalesce(listing.suburb_id,
    (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = listing.organization_id));
  is_staff_mod := public.can_moderate_incidents();
  -- Moderator path requires scope for THIS listing's suburb (fail closed, reads as not found).
  is_mod := public.has_moderator_scope(listing.organization_id, listing_suburb);
  IF NOT is_owner AND NOT is_mod THEN RAISE EXCEPTION 'not found'; END IF;

  IF is_owner AND NOT is_mod THEN
    IF listing.status = 'hidden' THEN
      RAISE EXCEPTION 'this listing is hidden; a moderator must restore it';
    END IF;
    IF next_status = 'paused' AND listing.status IN ('published', 'paused') THEN
      NULL;
    ELSIF next_status = 'published' AND listing.status = 'paused' THEN
      IF listing.moderation_reason = 'Owner moved neighbourhood'
         AND NOT listing.was_published AND listing.moderated_at IS NULL THEN
        RAISE EXCEPTION 'this listing needs moderator approval before it goes live';
      END IF;
    ELSIF next_status = 'removed' AND listing.status IN ('pending', 'published', 'paused') THEN
      NULL;
    ELSE
      RAISE EXCEPTION 'you cannot change this listing to that status';
    END IF;
  ELSE
    -- Moderator path: soft-hide / restore / approve. Grant-only moderators may not remove.
    IF NOT is_staff_mod AND next_status NOT IN ('published', 'hidden') THEN
      RAISE EXCEPTION 'you cannot change this listing to that status';
    END IF;
    IF next_status = 'published' AND listing.status IN ('pending', 'hidden', 'paused', 'published') THEN
      NULL;
    ELSIF next_status = 'hidden' THEN
      IF reason_text IS NULL THEN RAISE EXCEPTION 'please give a reason'; END IF;
    ELSIF next_status = 'removed' THEN
      NULL;
    ELSIF next_status = 'paused' AND is_owner THEN
      NULL;
    ELSE
      RAISE EXCEPTION 'you cannot change this listing to that status';
    END IF;
  END IF;

  UPDATE public.local_service_listings
  SET status = next_status,
      was_published = was_published OR next_status = 'published',
      moderation_reason = CASE
        WHEN is_mod AND next_status IN ('hidden', 'published') THEN reason_text
        ELSE moderation_reason END,
      moderated_by = CASE WHEN is_mod AND NOT is_owner THEN auth.uid() ELSE moderated_by END,
      moderated_at = CASE WHEN is_mod AND NOT is_owner THEN now() ELSE moderated_at END,
      updated_at = now()
  WHERE id = listing.id
  RETURNING * INTO row_out;

  IF is_mod AND NOT is_owner THEN
    PERFORM public.notify_app_user(
      listing.owner_user_id, 'moderation',
      CASE next_status
        WHEN 'published' THEN 'Your service listing was approved'
        WHEN 'hidden' THEN 'Your service listing was hidden'
        WHEN 'removed' THEN 'Your service listing was removed'
        ELSE 'Your service listing was updated' END,
      coalesce(reason_text, row_out.title), '/resident/services/mine'
    );
    PERFORM public.write_staff_activity(
      'service_listing_' || next_status,
      jsonb_build_object('listing_id', listing.id, 'reason', reason_text, 'suburb_id', listing_suburb)
        || CASE WHEN NOT is_staff_mod THEN jsonb_build_object('capability', 'resident_moderator') ELSE '{}'::jsonb END,
      auth.uid(), listing.organization_id
    );
  END IF;

  RETURN row_out;
END;
$$;

DROP FUNCTION IF EXISTS public.list_community_reports(text);
CREATE FUNCTION public.list_community_reports(p_status text DEFAULT 'open')
RETURNS TABLE (
  content_type text, content_id uuid, report_ids uuid[], report_count integer,
  reasons text[], details text[], status text,
  first_reported_at timestamptz, last_reported_at timestamptz,
  headline text, body_preview text, author_name text, author_badge text,
  content_hidden_at timestamptz, can_hide boolean, reporter_ids uuid[],
  suburb_id uuid, suburb_name text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  org_id uuid := public.working_organization_id();
  st text := coalesce(nullif(trim(p_status), ''), 'open');
  is_staff boolean;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF org_id IS NULL THEN RAISE EXCEPTION 'no neighbourhood selected'; END IF;
  IF NOT public.can_moderate_resident_content(org_id) THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF st NOT IN ('open', 'actioned', 'dismissed') THEN RAISE EXCEPTION 'unknown status'; END IF;
  is_staff := public.can_moderate_incidents();

  RETURN QUERY
  SELECT
    r.content_type, r.content_id,
    array_agg(r.id ORDER BY r.created_at),
    count(*)::integer,
    array_agg(DISTINCT r.reason),
    array_remove(array_agg(r.details ORDER BY r.created_at), NULL),
    st, min(r.created_at), max(r.created_at),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN coalesce(nullif(trim(b.headline), ''), 'Neighbourhood notice')
        WHEN r.content_type = 'service_listing' THEN coalesce(nullif(trim(sl.title), ''), 'Service listing')
        WHEN r.content_type = 'service_review' THEN 'Service review'
        WHEN r.content_type = 'city_hub_post' THEN coalesce(nullif(trim(hp.title), ''), 'City Hub post')
        WHEN r.content_type = 'chat_message' THEN 'Chat message'
        WHEN r.content_type = 'user_profile' THEN coalesce(nullif(trim(tu.full_name), ''), 'Member')
        WHEN r.content_type = 'incident_report' THEN
          CASE WHEN inc.id IS NULL THEN 'Incident report (no longer available)'
               ELSE 'Incident report: ' || coalesce(nullif(trim(inc.type::text), ''), 'incident') END
        WHEN r.content_type = 'criminal_profile' THEN
          CASE WHEN cp.id IS NULL THEN 'Suspect profile (no longer available)'
               ELSE coalesce(nullif(trim(cp.primary_name::text), ''), 'Suspect profile') END
        ELSE NULL
      END),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN left(b.body, 280)
        WHEN r.content_type = 'service_listing' THEN left(sl.description, 280)
        WHEN r.content_type = 'service_review' THEN left(sr.body, 280)
        WHEN r.content_type = 'city_hub_post' THEN left(hp.content, 280)
        WHEN r.content_type = 'chat_message' THEN
          CASE WHEN cm.visibility = 'patrol' AND NOT public.is_chat_ops_member() THEN 'Preview hidden'
               ELSE left(cm.text, 280) END
        WHEN r.content_type = 'user_profile' THEN NULL
        WHEN r.content_type = 'incident_report' AND inc.id IS NOT NULL THEN left(inc.description::text, 280)
        WHEN r.content_type = 'criminal_profile' AND cp.id IS NOT NULL THEN nullif(concat_ws(', ',
          'Status: ' || nullif(trim(cp.status::text), ''),
          'Risk: ' || nullif(trim(cp.risk_level::text), '')), '')
        ELSE NULL
      END),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN coalesce(nullif(trim(u.full_name), ''), 'Neighbourhood watch')
        WHEN r.content_type = 'service_listing' THEN coalesce(nullif(trim(slu.full_name), ''), 'Neighbour')
        WHEN r.content_type = 'service_review' THEN coalesce(nullif(trim(sru.full_name), ''), 'Neighbour')
        WHEN r.content_type = 'city_hub_post' THEN coalesce(nullif(trim(pu.full_name), ''), 'Author')
        WHEN r.content_type = 'chat_message' THEN coalesce(
          nullif(trim(cm.sender_name), ''), nullif(trim(smu.full_name), ''), 'Sender')
        WHEN r.content_type = 'user_profile' THEN coalesce(nullif(trim(tu.full_name), ''), 'Member')
        WHEN r.content_type = 'incident_report' AND inc.id IS NOT NULL THEN
          CASE WHEN coalesce(inc.is_anonymous_tip, false) THEN 'Anonymous tip'
               ELSE coalesce(nullif(trim(inc.submitted_by_name::text), ''), nullif(trim(incu.full_name), ''), 'Reporter') END
        WHEN r.content_type = 'criminal_profile' AND cp.id IS NOT NULL THEN
          coalesce(nullif(trim(cpu.full_name), ''), 'Creator')
        ELSE NULL
      END),
    max(b.author_badge),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN b.hidden_at
        WHEN r.content_type = 'service_listing' AND sl.status IN ('hidden', 'removed') THEN sl.moderated_at
        WHEN r.content_type = 'service_review' AND sr.status = 'hidden' THEN sr.updated_at
        WHEN r.content_type = 'city_hub_post' THEN hp.hidden_at
        ELSE NULL
      END),
    bool_or(
      (r.content_type = 'area_broadcast' AND b.id IS NOT NULL
        AND (public.is_area_broadcast_staff()
             OR (b.author_badge IS NOT NULL AND public.has_moderator_scope(r.organization_id,
                   coalesce(b.suburb_id, orgp.primary_suburb_id)))))
      OR (r.content_type = 'service_listing' AND sl.id IS NOT NULL
        AND public.has_moderator_scope(r.organization_id, coalesce(sl.suburb_id, orgp.primary_suburb_id)))
      OR (r.content_type = 'service_review' AND srl.id IS NOT NULL
        AND public.has_moderator_scope(r.organization_id, coalesce(srl.suburb_id, orgp.primary_suburb_id)))
      OR (r.content_type = 'city_hub_post' AND hp.id IS NOT NULL
        AND hp.status = 'published' AND hp.hidden_at IS NULL
        AND public.has_moderator_scope(r.organization_id, coalesce(
          CASE WHEN cardinality(hp.affected_suburb_ids) = 1 THEN hp.affected_suburb_ids[1] END,
          pu.home_suburb_id, orgp.primary_suburb_id)))
    ),
    -- Reporter identity only to incident staff; moderators get counts (unchanged, POPIA).
    CASE WHEN is_staff THEN array_remove(array_agg(r.reporter_user_id), NULL) ELSE NULL END,
    max((
      CASE r.content_type
        WHEN 'area_broadcast' THEN coalesce(b.suburb_id, orgp.primary_suburb_id)
        WHEN 'service_listing' THEN coalesce(sl.suburb_id, orgp.primary_suburb_id)
        WHEN 'service_review' THEN coalesce(srl.suburb_id, orgp.primary_suburb_id)
        WHEN 'city_hub_post' THEN coalesce(
          CASE WHEN cardinality(hp.affected_suburb_ids) = 1 THEN hp.affected_suburb_ids[1] END,
          pu.home_suburb_id, orgp.primary_suburb_id)
        WHEN 'chat_message' THEN coalesce(cm.suburb_id, orgp.primary_suburb_id)
        WHEN 'user_profile' THEN coalesce(trp.suburb_id, tu.home_suburb_id, orgp.primary_suburb_id)
        ELSE orgp.primary_suburb_id
      END)::text)::uuid,
    max(subn.name)
  FROM public.community_content_reports r
  JOIN public.organizations orgp ON orgp.id = r.organization_id
  LEFT JOIN public.area_broadcasts b
    ON r.content_type = 'area_broadcast' AND b.id = r.content_id AND b.organization_id = r.organization_id
  LEFT JOIN public.users u ON u.id = b.author_id
  LEFT JOIN public.local_service_listings sl
    ON r.content_type = 'service_listing' AND sl.id = r.content_id AND sl.organization_id = r.organization_id
  LEFT JOIN public.users slu ON slu.id = sl.owner_user_id
  LEFT JOIN public.local_service_reviews sr
    ON r.content_type = 'service_review' AND sr.id = r.content_id AND sr.organization_id = r.organization_id
  LEFT JOIN public.local_service_listings srl
    ON sr.id IS NOT NULL AND srl.id = sr.listing_id
  LEFT JOIN public.users sru ON sru.id = sr.reviewer_user_id
  LEFT JOIN public.city_hub_posts hp
    ON r.content_type = 'city_hub_post' AND hp.id = r.content_id AND hp.author_organization_id = r.organization_id
  LEFT JOIN public.users pu ON pu.id = hp.created_by_user_id
  LEFT JOIN public.chat_messages cm
    ON r.content_type = 'chat_message' AND cm.id = r.content_id AND cm.organization_id = r.organization_id
  LEFT JOIN public.users smu ON smu.id = cm.sender_id
  LEFT JOIN public.users tu ON r.content_type = 'user_profile' AND tu.id = r.content_id
  LEFT JOIN public.resident_profiles trp ON trp.user_id = tu.id
  LEFT JOIN public.incidents inc
    ON r.content_type = 'incident_report' AND inc.id = r.content_id AND inc.organization_id = r.organization_id
  LEFT JOIN public.users incu
    ON inc.id IS NOT NULL AND incu.id::text = coalesce(inc.submitted_by::text, inc.reporter_id::text)
  LEFT JOIN public.criminal_profiles cp
    ON r.content_type = 'criminal_profile' AND cp.id = r.content_id AND cp.organization_id = r.organization_id
  LEFT JOIN public.users cpu
    ON cp.id IS NOT NULL AND cpu.id::text = cp.created_by::text
  LEFT JOIN public.suburbs subn ON subn.id = (
      CASE r.content_type
        WHEN 'area_broadcast' THEN coalesce(b.suburb_id, orgp.primary_suburb_id)
        WHEN 'service_listing' THEN coalesce(sl.suburb_id, orgp.primary_suburb_id)
        WHEN 'service_review' THEN coalesce(srl.suburb_id, orgp.primary_suburb_id)
        WHEN 'city_hub_post' THEN coalesce(
          CASE WHEN cardinality(hp.affected_suburb_ids) = 1 THEN hp.affected_suburb_ids[1] END,
          pu.home_suburb_id, orgp.primary_suburb_id)
        WHEN 'chat_message' THEN coalesce(cm.suburb_id, orgp.primary_suburb_id)
        WHEN 'user_profile' THEN coalesce(trp.suburb_id, tu.home_suburb_id, orgp.primary_suburb_id)
        ELSE orgp.primary_suburb_id
      END)
  WHERE r.organization_id = org_id
    AND r.status = st
    AND (r.content_type <> 'criminal_profile' OR public.can_view_criminal_intelligence())
    AND (r.content_type <> 'incident_report' OR public.can_view_criminal_intelligence())
    -- Incident/suspect reports stay with incident staff, never the moderator queue.
    AND (r.content_type NOT IN ('incident_report', 'criminal_profile') OR public.can_moderate_incidents())
    -- Grant moderators: strictly their assigned suburb(s). Staff roles pass via has_moderator_scope.
    AND (
      public.can_moderate_incidents()
      OR public.has_moderator_scope(r.organization_id,
        CASE r.content_type
          WHEN 'area_broadcast' THEN coalesce(b.suburb_id, orgp.primary_suburb_id)
          WHEN 'service_listing' THEN coalesce(sl.suburb_id, orgp.primary_suburb_id)
          WHEN 'service_review' THEN coalesce(srl.suburb_id, orgp.primary_suburb_id)
          WHEN 'city_hub_post' THEN coalesce(
            CASE WHEN cardinality(hp.affected_suburb_ids) = 1 THEN hp.affected_suburb_ids[1] END,
            pu.home_suburb_id, orgp.primary_suburb_id)
          WHEN 'chat_message' THEN coalesce(cm.suburb_id, orgp.primary_suburb_id)
          WHEN 'user_profile' THEN coalesce(trp.suburb_id, tu.home_suburb_id, orgp.primary_suburb_id)
          ELSE orgp.primary_suburb_id
        END)
    )
  GROUP BY r.content_type, r.content_id
  ORDER BY max(r.created_at) DESC
  LIMIT 100;
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_community_report(
  p_report_id uuid, p_status text, p_note text DEFAULT NULL, p_hide_content boolean DEFAULT false
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.community_content_reports;
  cleaned_note text := nullif(trim(p_note), '');
  n integer;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  SELECT * INTO r FROM public.community_content_reports WHERE id = p_report_id FOR UPDATE;
  IF r.id IS NULL OR r.organization_id NOT IN (SELECT public.current_org_ids()) THEN
    RAISE EXCEPTION 'report not found';
  END IF;
  IF NOT public.can_moderate_resident_content(r.organization_id) THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF r.content_type = 'criminal_profile' AND NOT public.can_view_criminal_intelligence() THEN
    RAISE EXCEPTION 'report not found';
  END IF;
  IF r.content_type = 'incident_report' AND NOT public.can_view_criminal_intelligence() THEN
    RAISE EXCEPTION 'report not found';
  END IF;
  -- Grant moderators: suburb scope only, and never incident/suspect reports.
  IF NOT public.can_moderate_incidents() THEN
    IF r.content_type IN ('incident_report', 'criminal_profile') THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
    IF NOT public.has_moderator_scope(r.organization_id,
        public.community_report_suburb(r.content_type, r.content_id, r.organization_id)) THEN
      RAISE EXCEPTION 'forbidden';
    END IF;
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('actioned', 'dismissed') THEN
    RAISE EXCEPTION 'status must be actioned or dismissed';
  END IF;
  IF cleaned_note IS NOT NULL AND char_length(cleaned_note) > 1000 THEN
    RAISE EXCEPTION 'note is too long';
  END IF;
  IF r.status <> 'open' THEN RAISE EXCEPTION 'report already handled'; END IF;

  IF coalesce(p_hide_content, false) THEN
    IF r.content_type = 'area_broadcast' THEN
      PERFORM public.hide_area_broadcast(r.content_id, left(cleaned_note, 300));
    ELSIF r.content_type = 'service_listing' THEN
      PERFORM public.set_service_listing_status(r.content_id, 'hidden', left(coalesce(cleaned_note, 'Reported'), 300));
    ELSIF r.content_type = 'service_review' THEN
      PERFORM public.hide_service_review(r.content_id, left(coalesce(cleaned_note, 'Reported'), 300));
    ELSIF r.content_type = 'city_hub_post' THEN
      UPDATE public.city_hub_posts
      SET hidden_at = now(), hidden_by = auth.uid(),
          hidden_reason = left(coalesce(cleaned_note, 'Reported'), 300)
      WHERE id = r.content_id AND hidden_at IS NULL;
    ELSE
      RAISE EXCEPTION 'this content cannot be hidden yet';
    END IF;
  END IF;

  UPDATE public.community_content_reports
  SET status = p_status, handled_by = auth.uid(), handled_at = now(), resolution_note = cleaned_note
  WHERE content_type = r.content_type AND content_id = r.content_id
    AND organization_id = r.organization_id AND status = 'open';
  GET DIAGNOSTICS n = ROW_COUNT;

  PERFORM public.write_staff_activity(
    'content_report_resolved',
    jsonb_build_object(
      'content_type', r.content_type, 'content_id', r.content_id,
      'status', p_status, 'reports', n,
      'hidden', coalesce(p_hide_content, false), 'note', cleaned_note,
      'suburb_id', public.community_report_suburb(r.content_type, r.content_id, r.organization_id)
    ) || CASE WHEN NOT public.can_moderate_incidents()
              THEN jsonb_build_object('capability', 'resident_moderator')
              ELSE '{}'::jsonb END,
    auth.uid(), r.organization_id
  );

  RETURN n;
END;
$$;

-- Direct-table RLS: moderators only see non-published rows / reports in their suburbs.
DROP POLICY IF EXISTS local_service_listings_select ON public.local_service_listings;
CREATE POLICY local_service_listings_select ON public.local_service_listings
  FOR SELECT TO authenticated
  USING (
    owner_user_id = (SELECT auth.uid())
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND (status = 'published' OR public.has_moderator_scope(organization_id,
        coalesce(suburb_id, (SELECT o.primary_suburb_id FROM public.organizations o WHERE o.id = organization_id))))
    )
    OR (
      status = 'published'
      AND show_to_neighbours
      AND public.is_direct_neighbour_org(organization_id)
    )
  );

DROP POLICY IF EXISTS local_service_reviews_select ON public.local_service_reviews;
CREATE POLICY local_service_reviews_select ON public.local_service_reviews
  FOR SELECT TO authenticated
  USING (
    reviewer_user_id = (SELECT auth.uid())
    OR (
      organization_id IN (SELECT public.current_org_ids())
      AND (status = 'published' OR public.has_moderator_scope(organization_id,
        public.service_review_suburb(id)))
    )
  );

DROP POLICY IF EXISTS community_reports_select ON public.community_content_reports;
CREATE POLICY community_reports_select ON public.community_content_reports
  FOR SELECT TO authenticated
  USING (
    reporter_user_id = (SELECT auth.uid())
    OR (
      public.has_moderator_scope(organization_id,
        public.community_report_suburb(content_type, content_id, organization_id))
      AND (content_type <> 'criminal_profile' OR public.can_view_criminal_intelligence())
      AND (content_type <> 'incident_report' OR public.can_view_criminal_intelligence())
      AND (content_type NOT IN ('incident_report', 'criminal_profile')
           OR public.can_moderate_incidents())
    )
  );

-- ---------------------------------------------------------------------------
-- 7) Resident verification: moderator verify / vouch, strictly in-scope
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.moderator_verify_resident(
  p_resident_user_id uuid, p_action text DEFAULT 'verify'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  target public.users;
  target_org uuid;
  target_suburb uuid;
  v_action text := lower(coalesce(nullif(trim(p_action), ''), 'verify'));
  vouch_count integer;
  is_grant_mod boolean;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF v_action NOT IN ('verify', 'vouch') THEN RAISE EXCEPTION 'unknown action'; END IF;
  IF p_resident_user_id IS NULL OR p_resident_user_id::text = auth.uid()::text THEN
    RAISE EXCEPTION 'you cannot verify yourself';
  END IF;

  SELECT * INTO target FROM public.users WHERE id = p_resident_user_id;
  IF target.id IS NULL THEN RAISE EXCEPTION 'resident not found'; END IF;
  -- Moderators may NEVER verify staff roles (nw_admin, committee, patroller, ...).
  IF replace(lower(trim(target.role::text)), '-', '_') NOT IN ('resident', 'user') THEN
    RAISE EXCEPTION 'only household resident accounts can be verified here';
  END IF;

  target_org := coalesce(
    target.organization_id,
    (SELECT om.organization_id FROM public.organization_members om
      WHERE om.user_id = target.id AND om.status = 'active'
      ORDER BY om.joined_at LIMIT 1),
    public.working_organization_id()
  );
  target_suburb := public.resident_suburb_for_org(target.id, target_org);

  is_grant_mod := public.has_org_capability('resident_moderator', target_org);
  IF NOT public.has_moderator_scope(target_org, target_suburb)
     OR NOT (is_grant_mod OR public.can_moderate_incidents()
             OR public.is_global_app_staff() OR public.is_platform_staff()) THEN
    RAISE EXCEPTION 'outside your assigned suburb';
  END IF;

  IF public.is_verified_household(target.id) THEN
    RETURN jsonb_build_object('ok', true, 'already_verified', true, 'method', 'existing',
                              'suburb_id', target_suburb);
  END IF;

  IF v_action = 'vouch' THEN
    IF NOT public.is_verified_household(auth.uid()) THEN
      RAISE EXCEPTION 'only verified residents can vouch';
    END IF;
    INSERT INTO public.resident_verification_vouchers (resident_user_id, voucher_user_id)
    VALUES (target.id, auth.uid())
    ON CONFLICT (resident_user_id, voucher_user_id) DO NOTHING;
    SELECT count(*)::integer INTO vouch_count
    FROM public.resident_verification_vouchers WHERE resident_user_id = target.id;
    PERFORM public.write_staff_activity(
      'moderator_resident_vouch',
      jsonb_build_object('target_user_id', target.id, 'suburb_id', target_suburb, 'vouch_count', vouch_count)
        || CASE WHEN is_grant_mod THEN jsonb_build_object('capability', 'resident_moderator') ELSE '{}'::jsonb END,
      auth.uid(), target_org
    );
    IF vouch_count >= 2 THEN
      PERFORM public.mark_resident_verified(target.id, 'vouch');
      RETURN jsonb_build_object('ok', true, 'already_verified', false, 'vouch_count', vouch_count,
                                'method', 'vouch', 'suburb_id', target_suburb);
    END IF;
    RETURN jsonb_build_object('ok', true, 'already_verified', false, 'vouch_count', vouch_count,
                              'method', NULL, 'suburb_id', target_suburb);
  END IF;

  PERFORM public.mark_resident_verified(target.id, 'moderator');
  PERFORM public.write_staff_activity(
    'moderator_resident_verified',
    jsonb_build_object('target_user_id', target.id, 'suburb_id', target_suburb)
      || CASE WHEN is_grant_mod THEN jsonb_build_object('capability', 'resident_moderator') ELSE '{}'::jsonb END,
    auth.uid(), target_org
  );
  RETURN jsonb_build_object('ok', true, 'already_verified', false, 'method', 'moderator',
                            'suburb_id', target_suburb);
END;
$$;

CREATE OR REPLACE FUNCTION public.list_pending_residents_for_moderator()
RETURNS TABLE (
  user_id uuid, full_name text, street_label text, avatar_url text,
  created_at timestamptz, vouch_count integer, vouched_by_me boolean,
  suburb_id uuid, suburb_name text, organization_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  RETURN QUERY
  WITH scoped AS (
    SELECT
      u.id AS uid,
      u.full_name, u.avatar_url, u.created_at,
      coalesce(nullif(trim(rp.home_address), ''), u.address) AS addr,
      coalesce(
        u.organization_id,
        (SELECT om.organization_id FROM public.organization_members om
          WHERE om.user_id = u.id AND om.status = 'active' ORDER BY om.joined_at LIMIT 1),
        public.working_organization_id()) AS org_id,
      coalesce(rp.suburb_id, u.home_suburb_id) AS own_suburb
    FROM public.users u
    LEFT JOIN public.resident_profiles rp ON rp.user_id = u.id
    WHERE u.id::text <> auth.uid()::text
      AND replace(lower(trim(u.role::text)), '-', '_') IN ('resident', 'user')
      AND rp.verification_date IS NULL
      AND public.resident_in_caller_scope(u.id)
  )
  SELECT
    s.uid, s.full_name,
    public.resident_street_label(s.addr),
    s.avatar_url, s.created_at,
    coalesce(v.vouch_count, 0)::integer,
    coalesce(v.vouched_by_me, false),
    coalesce(s.own_suburb, o.primary_suburb_id),
    coalesce(sn.name, ''),
    s.org_id
  FROM scoped s
  LEFT JOIN public.organizations o ON o.id = s.org_id
  LEFT JOIN public.suburbs sn ON sn.id = coalesce(s.own_suburb, o.primary_suburb_id)
  LEFT JOIN LATERAL (
    SELECT count(*)::integer AS vouch_count,
           bool_or(vv.voucher_user_id::text = auth.uid()::text) AS vouched_by_me
    FROM public.resident_verification_vouchers vv
    WHERE vv.resident_user_id = s.uid
  ) v ON true
  WHERE (
      public.is_verified_household(auth.uid())
      OR public.is_resident_staff_verifier()
    )
    AND (
      public.can_moderate_incidents()
      OR public.is_global_app_staff()
      OR public.is_platform_staff()
      OR public.has_moderator_scope(s.org_id, coalesce(s.own_suburb, o.primary_suburb_id))
    )
  ORDER BY s.full_name NULLS LAST, s.created_at DESC;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8) Grants (REVOKE PUBLIC/anon; EXECUTE to authenticated + service_role)
-- ---------------------------------------------------------------------------
DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.org_suburb_is_active(uuid, uuid)',
    'public.org_active_suburb_ids(uuid)',
    'public.is_org_committee_member(uuid)',
    'public.moderator_suburb_ids(uuid)',
    'public.resident_suburb_for_org(uuid, uuid)',
    'public.has_moderator_scope(uuid, uuid)',
    'public.community_report_suburb(text, uuid, uuid)',
    'public.service_review_suburb(uuid)',
    'public.get_my_moderator_suburbs()',
    'public.list_my_org_suburbs()',
    'public.can_manage_org_capabilities(uuid)',
    'public.can_manage_org_capability_for(uuid, text)',
    'public.org_capability_appointer_role(uuid)',
    'public.can_moderate_resident_content(uuid)',
    'public.grant_org_capability(uuid, text, text, text, timestamptz, uuid[])',
    'public.revoke_org_capability(uuid, text)',
    'public.list_org_capability_grants(boolean)',
    'public.post_area_broadcast(text, text, uuid)',
    'public.list_area_broadcasts(integer)',
    'public.list_hidden_area_broadcasts(integer)',
    'public.hide_area_broadcast(uuid, text)',
    'public.restore_area_broadcast(uuid)',
    'public.set_service_listing_status(uuid, text, text)',
    'public.list_community_reports(text)',
    'public.resolve_community_report(uuid, text, text, boolean)',
    'public.moderator_verify_resident(uuid, text)',
    'public.list_pending_residents_for_moderator()',
    'public.trg_org_capability_grant_suburb_valid()',
    'public.trg_log_watch_staff_broadcast()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Verification (read-only, run manually in the SQL editor)
-- ---------------------------------------------------------------------------
-- POST-CHECKS (after applying):
--   SELECT to_regclass('public.org_capability_grant_suburbs');  -- not NULL
--   SELECT count(*) FROM public.org_capability_grant_suburbs;   -- backfilled moderator rows
--   -- Fail-closed proof: a moderator grant with NO suburb rows scopes nowhere:
--   SELECT public.has_moderator_scope('<org>', '<any-suburb>') AS scoped;  -- run as that moderator -> false
--   SELECT column_name FROM information_schema.columns
--    WHERE table_name IN ('area_broadcasts','local_service_listings','resident_profiles')
--      AND column_name = 'suburb_id';  -- 3 rows
--   SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_ok
--   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
--   WHERE p.proname IN ('has_moderator_scope','grant_org_capability','moderator_verify_resident',
--     'post_area_broadcast','set_service_listing_status','list_org_capability_grants')
--   ORDER BY 1;  -- anon_ok false everywhere

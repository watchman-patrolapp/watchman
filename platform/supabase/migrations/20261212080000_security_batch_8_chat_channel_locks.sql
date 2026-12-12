-- Security Batch 8 — chat channel locks (F13, F26, F33/F59, F32/F60)
-- Additive and idempotent. Safe to run more than once in the SQL editor.
-- Does not edit any historical migration.
--
-- F13: residents could UPDATE their own chat row into the patrol channel
--      (visibility / is_critical / sender_id / organization_id).
-- F26: chat_messages_insert_channel let any sender insert a patrol-channel
--      critical row by setting is_critical = true. Resident SOS now posts
--      through post_sos_chat_message(), a SECURITY DEFINER RPC that requires
--      an active (unresolved) sos_alerts row for the caller in that org.
-- F33/F59: chat_unread_for_me(uuid, text) counted other watches' patrol chat
--      and let non-ops callers ask for the patrol channel.
-- F32/F60: chat_message_reads_insert_own allowed forged read receipts on
--      foreign-watch or patrol (invisible) messages.
--
-- Live-DB note: user/sender comparisons against auth.uid() use ::text casts
-- because some legacy columns are text while auth.uid() returns uuid.

-- ---------------------------------------------------------------------------
-- Pre-check: prerequisites from earlier migrations must be present.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.chat_messages') IS NULL
     OR to_regclass('public.chat_message_reads') IS NULL
     OR to_regclass('public.chat_read_state') IS NULL
     OR to_regclass('public.sos_alerts') IS NULL THEN
    RAISE EXCEPTION 'security_batch_8: prerequisite chat/sos tables missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name IN ('sender_id', 'organization_id', 'visibility', 'is_critical', 'expires_at', 'created_at')
    GROUP BY table_schema, table_name
    HAVING count(*) = 6
  ) THEN
    RAISE EXCEPTION 'security_batch_8: chat_messages columns missing';
  END IF;

  IF to_regprocedure('public.current_org_ids()') IS NULL
     OR to_regprocedure('public.is_chat_ops_member()') IS NULL
     OR to_regprocedure('public.working_organization_id()') IS NULL THEN
    RAISE EXCEPTION 'security_batch_8: prerequisite helper functions missing';
  END IF;
END $$;

-- Additive guards so the RPC below compiles/reads even on a schema that has
-- not picked up the earlier column migrations yet.
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS client_message_id text;

CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_sender_client_message_id_uidx
  ON public.chat_messages (sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

ALTER TABLE public.sos_alerts
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

-- ---------------------------------------------------------------------------
-- F26: narrow SECURITY DEFINER RPC for resident SOS -> patrol chat.
-- Requires an active SOS alert for the caller in the target organisation.
-- sender_id is always the caller; the row is always patrol + critical.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_sos_chat_message(
  p_incident_id uuid DEFAULT NULL,
  p_organization_id uuid DEFAULT NULL,
  p_text text DEFAULT NULL,
  p_sender_name text DEFAULT NULL,
  p_sender_avatar text DEFAULT NULL,
  p_type text DEFAULT 'text',
  p_location_lat double precision DEFAULT NULL,
  p_location_lng double precision DEFAULT NULL,
  p_location_address text DEFAULT NULL,
  p_client_message_id text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_org uuid := p_organization_id;
  v_name text;
  v_existing uuid;
  v_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF v_org IS NULL OR v_org NOT IN (SELECT public.current_org_ids()) THEN
    RAISE EXCEPTION 'organization not in caller scope';
  END IF;

  -- Tied to an active SOS alert for this caller in this org. When the
  -- incident is known (normal web/Android SOS flow) it must match exactly;
  -- legacy queued retries may omit it but still need an active alert.
  IF NOT EXISTS (
    SELECT 1
    FROM public.sos_alerts s
    WHERE s.resident_id::text = v_uid::text
      AND s.organization_id = v_org
      AND s.resolved_at IS NULL
      AND (p_incident_id IS NULL OR s.incident_id = p_incident_id)
  ) THEN
    RAISE EXCEPTION 'no active SOS alert for caller in organization';
  END IF;

  IF p_text IS NULL OR trim(p_text) = '' THEN
    RAISE EXCEPTION 'SOS chat text required';
  END IF;

  IF coalesce(p_type, 'text') NOT IN ('text', 'location') THEN
    RAISE EXCEPTION 'unsupported SOS chat type';
  END IF;

  IF p_location_lat IS NOT NULL AND p_location_lat NOT BETWEEN -90 AND 90 THEN
    RAISE EXCEPTION 'invalid location_lat';
  END IF;
  IF p_location_lng IS NOT NULL AND p_location_lng NOT BETWEEN -180 AND 180 THEN
    RAISE EXCEPTION 'invalid location_lng';
  END IF;

  IF p_client_message_id IS NOT NULL AND trim(p_client_message_id) <> '' THEN
    SELECT cm.id INTO v_existing
    FROM public.chat_messages cm
    WHERE cm.sender_id::text = v_uid::text
      AND cm.client_message_id = trim(p_client_message_id);
    IF v_existing IS NOT NULL THEN
      RETURN v_existing;
    END IF;
  END IF;

  SELECT coalesce(
    nullif(trim(p_sender_name), ''),
    nullif(trim(u.full_name), ''),
    'Resident'
  ) INTO v_name
  FROM public.users u
  WHERE u.id::text = v_uid::text;
  v_name := coalesce(v_name, 'Resident');

  INSERT INTO public.chat_messages (
    sender_id, sender_name, sender_avatar, text, type,
    is_critical, visibility, expires_at, organization_id,
    location_lat, location_lng, location_address, client_message_id
  ) VALUES (
    v_uid,
    left(v_name, 200),
    p_sender_avatar,
    left(trim(p_text), 4000),
    coalesce(p_type, 'text'),
    true,
    'patrol',
    now() + interval '24 hours',
    v_org,
    p_location_lat,
    p_location_lng,
    p_location_address,
    nullif(trim(coalesce(p_client_message_id, '')), '')
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text) TO service_role;

-- ---------------------------------------------------------------------------
-- F13: BEFORE UPDATE trigger — non-ops senders cannot move a row between
-- channels, flip critical, or reassign sender/org. service_role bypasses.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lock_chat_message_channel_fields()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user IN ('service_role', 'supabase_admin', 'postgres')
     OR coalesce(auth.role(), '') = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF public.is_chat_ops_member() THEN
    RETURN NEW;
  END IF;

  IF NEW.visibility IS DISTINCT FROM OLD.visibility
     OR coalesce(NEW.is_critical, false) IS DISTINCT FROM coalesce(OLD.is_critical, false)
     OR NEW.sender_id::text IS DISTINCT FROM OLD.sender_id::text
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    RAISE EXCEPTION 'chat channel fields are locked for non-ops senders'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chat_messages_lock_channel_fields ON public.chat_messages;
CREATE TRIGGER chat_messages_lock_channel_fields
  BEFORE UPDATE ON public.chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.lock_chat_message_channel_fields();

-- ---------------------------------------------------------------------------
-- F13/F26: restate INSERT/UPDATE policies. SELECT/DELETE unchanged from
-- 20260820060000_org_isolation_hardening.sql.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS chat_messages_insert_channel ON public.chat_messages;
CREATE POLICY chat_messages_insert_channel ON public.chat_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_id::text = auth.uid()::text
    AND organization_id IN (SELECT public.current_org_ids())
    AND (
      (
        visibility = 'resident'
        AND coalesce(is_critical, false) IS NOT TRUE
      )
      OR public.is_chat_ops_member()
    )
  );

DROP POLICY IF EXISTS chat_messages_update_own ON public.chat_messages;
CREATE POLICY chat_messages_update_own ON public.chat_messages
  FOR UPDATE TO authenticated
  USING (
    organization_id IN (SELECT public.current_org_ids())
    AND (sender_id::text = auth.uid()::text OR public.is_chat_ops_member())
  )
  WITH CHECK (
    organization_id IN (SELECT public.current_org_ids())
    AND (sender_id::text = auth.uid()::text OR public.is_chat_ops_member())
    AND (
      public.is_chat_ops_member()
      OR (
        visibility = 'resident'
        AND coalesce(is_critical, false) IS NOT TRUE
      )
    )
  );

-- ---------------------------------------------------------------------------
-- F33/F59: chat_unread_for_me — explicit foreign org returns 0 for the
-- channel count, and non-ops callers are forced to the resident channel.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.chat_unread_for_me(
  p_organization_id uuid DEFAULT NULL,
  p_visibility text DEFAULT NULL
)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH allowed_org AS (
    SELECT COALESCE(p_organization_id, public.working_organization_id()) AS org_id
  ),
  org_guard AS (
    SELECT (
      p_organization_id IS NULL
      OR p_organization_id IN (SELECT public.current_org_ids())
    ) AS ok
  ),
  channel AS (
    SELECT CASE
      WHEN public.is_chat_ops_member() THEN
        COALESCE(
          nullif(trim(p_visibility), ''),
          'patrol'
        )
      ELSE 'resident'
    END AS visibility
  ),
  boundary AS (
    SELECT CASE
      WHEN (SELECT visibility FROM channel) = 'resident' THEN
        COALESCE(
          (SELECT m.created_at
           FROM public.chat_messages m
           JOIN public.chat_read_state crs
             ON crs.user_id::text = auth.uid()::text
            AND m.id::text = crs.resident_last_read_message_id::text),
          (SELECT crs2.resident_last_read_at FROM public.chat_read_state crs2 WHERE crs2.user_id::text = auth.uid()::text),
          CASE
            WHEN public.is_chat_ops_member() THEN NULL
            ELSE (SELECT crs3.last_read_at FROM public.chat_read_state crs3 WHERE crs3.user_id::text = auth.uid()::text)
          END,
          '-infinity'::timestamptz
        )
      ELSE
        COALESCE(
          (SELECT m.created_at
           FROM public.chat_messages m
           JOIN public.chat_read_state crs
             ON crs.user_id::text = auth.uid()::text
            AND m.id::text = crs.last_read_message_id::text),
          (SELECT crs2.last_read_at FROM public.chat_read_state crs2 WHERE crs2.user_id::text = auth.uid()::text),
          '-infinity'::timestamptz
        )
    END AS t
  )
  SELECT count(*)::int
  FROM public.chat_messages cm, boundary b, allowed_org ao, channel ch, org_guard og
  WHERE og.ok
    AND cm.sender_id::text IS DISTINCT FROM auth.uid()::text
    AND cm.expires_at > now()
    AND cm.created_at > b.t
    AND ao.org_id IS NOT NULL
    AND cm.organization_id = ao.org_id
    AND coalesce(cm.visibility, 'patrol') = ch.visibility;
$$;

CREATE OR REPLACE FUNCTION public.chat_unread_for_me()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.chat_unread_for_me(NULL::uuid, NULL::text);
$$;

REVOKE ALL ON FUNCTION public.chat_unread_for_me(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.chat_unread_for_me(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.chat_unread_for_me() TO authenticated;

-- ---------------------------------------------------------------------------
-- F32/F60: read receipts only for messages in the caller's orgs that the
-- caller may see (resident channel, or any channel for ops members).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS chat_message_reads_insert_own ON public.chat_message_reads;
CREATE POLICY chat_message_reads_insert_own ON public.chat_message_reads
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id::text = auth.uid()::text
    AND EXISTS (
      SELECT 1
      FROM public.chat_messages cm
      WHERE cm.id::text = chat_message_reads.message_id::text
        AND cm.organization_id IN (SELECT public.current_org_ids())
        AND (
          cm.visibility = 'resident'
          OR public.is_chat_ops_member()
        )
    )
  );

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'chat_messages_lock_channel_fields'
      AND tgrelid = 'public.chat_messages'::regclass
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'security_batch_8: lock trigger missing';
  END IF;

  IF to_regprocedure('public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text)') IS NULL THEN
    RAISE EXCEPTION 'security_batch_8: post_sos_chat_message missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'chat_messages'
      AND policyname = 'chat_messages_insert_channel'
      AND coalesce(with_check, '') NOT LIKE '%coalesce(is_critical, false) IS TRUE%'
  ) THEN
    RAISE EXCEPTION 'security_batch_8: insert policy rollback check failed';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'chat_message_reads'
      AND policyname = 'chat_message_reads_insert_own'
      AND coalesce(with_check, '') LIKE '%current_org_ids%'
  ) THEN
    RAISE EXCEPTION 'security_batch_8: reads policy missing org guard';
  END IF;

  RAISE NOTICE 'OK: security_batch_8_chat_channel_locks verified';
END $$;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- 20261212140000_security_batch_14_final_guards.sql
-- Security Batch 14 (final) (F68, F38, F40, F46). Additive and idempotent:
-- safe to re-run. Changes NO rows. It only replaces helper/RPC bodies,
-- adds two criminal-photo helpers plus a write trigger, and retires the
-- unilateral neighbour edge in set_org_neighbour.
--
--   F68  A criminal_profiles row in watch B could reference a
--        criminal-photos object uploaded by (and linked from) watch A and
--        thereby read watch A's photo: can_read_criminal_photo granted
--        read when ANY linked profile was in the caller's orgs.
--        Object paths are criminal-profiles/{uploader uuid}/{file} - there
--        is no org prefix - so ownership is derived from the uploader:
--        the uploader's home org / active memberships.
--        (a) can_read_criminal_photo now additionally requires the
--            uploader to be scoped to (have an org/membership in) the
--            caller's orgs for the linked branch. Global/platform staff
--            keep the previous behaviour. When the uploader cannot be
--            scoped at all (deleted user, unparseable path, or global/
--            platform staff uploader) the previous linked-in-caller-orgs
--            rule applies ONLY when no profile outside the caller's orgs
--            references the object, so a known foreign link still blocks.
--        (b) A BEFORE INSERT/UPDATE trigger on criminal_profiles checks
--            only NEWLY ADDED photo_urls (INSERT: all; UPDATE: paths not
--            already on the row). A newly added criminal-photos/criminal-
--            profiles path must be uploaded by a user scoped to the
--            profile's organization_id and must not already be referenced
--            by a profile in another org. Paths already on the row are
--            never re-checked, so unrelated edits of legacy rows (and
--            removing/reordering paths) are unaffected. service_role /
--            SECURITY DEFINER RPC / migration writes (auth.uid() IS NULL
--            or current_user outside authenticated/anon) and global/
--            platform staff pass through.
--
--   F38  delete_sos_board_alert deleted SOS chat messages by sender and
--        time window only, across ALL watches. The chat cleanup is now
--        scoped to organization_id = the alert's organization_id, the
--        sender comparison is cast ::text = ::text, and the row must be
--        an SOS delivery row (critical, or the patrol channel).
--
--   F40  list_community_reports gated criminal_profile rows with
--        can_view_criminal_intelligence() but not incident_report rows,
--        and report_community_content accepted reports of any incident
--        in the caller's watch. A resident_moderator (capability grant,
--        usually role 'resident') could therefore read other households'
--        incident descriptions/reporter names in the moderation queue.
--        Now, mirroring incidents_select_org (20261118020000):
--        incident_report rows are listed only when
--        can_view_criminal_intelligence(), report_community_content
--        refuses incident_report unless the caller can view that
--        incident (same watch AND can_view_criminal_intelligence();
--        the submitter still cannot report their own), and
--        resolve_community_report gets the same incident gate as
--        criminal_profile for consistency.
--
--   F46  set_org_neighbour inserted BOTH directions and deleted both,
--        so watch A's nw_admin could unilaterally link A<->B (and see
--        B's opted-in listings incl. phone/WhatsApp) and unilaterally
--        break B's link. Now set_org_neighbour only inserts/deletes the
--        caller's own outgoing edge (home -> neighbour), and
--        direct_neighbour_org_ids() (used by search_local_services,
--        is_direct_neighbour_org and can_access_service_listing)
--        returns a neighbour only when BOTH edges exist. Pre-existing
--        approved pairs already have both rows, so they are unaffected;
--        a one-way edge now reads as a pending request.
--        list_my_org_neighbours gains a neighbour_enabled column (the
--        reverse edge exists) so the web UI can show pending links;
--        its first three columns are unchanged.
--
-- User-id comparisons against auth.uid() are cast ::text =
-- auth.uid()::text where the column may be text on the live DB.
--
-- Run the whole file at once in the Supabase SQL editor. A multi-statement
-- run is one transaction, so if the verification block at the end fails,
-- nothing in this file is kept.
-- =============================================================================

-- 0) Preconditions ------------------------------------------------------------
DO $pre$
DECLARE
  missing text := '';
  fn text;
  col text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.try_uuid(text)',
    'public.is_global_app_staff()',
    'public.is_platform_staff()',
    'public.current_org_ids()',
    'public.working_organization_id()',
    'public.normalized_app_role(text)',
    'public.can_view_criminal_intelligence()',
    'public.criminal_photo_uploader_id(text)',
    'public.criminal_photo_url_matches(text, text)',
    'public.criminal_photo_linked_org_ids(text)',
    'public.criminal_photo_visible_in_caller_orgs(text)',
    'public.criminal_photo_blocked_by_other_org(text)',
    'public.criminal_photo_caller_is_uploader(text, text)',
    'public.criminal_photo_uploader_in_caller_orgs(text, text)',
    'public.can_read_criminal_photo(text, text)',
    'public.is_sos_history_manager()',
    'public.delete_sos_board_alert(uuid)',
    'public.can_moderate_incidents()',
    'public.can_moderate_resident_content(uuid)',
    'public.report_community_content(text, uuid, text, text)',
    'public.list_community_reports(text)',
    'public.resolve_community_report(uuid, text, text, boolean)',
    'public.can_access_service_listing(uuid)',
    'public.can_manage_org_capabilities(uuid)',
    'public.direct_neighbour_org_ids()',
    'public.is_direct_neighbour_org(uuid)',
    'public.list_my_org_neighbours()',
    'public.set_org_neighbour(uuid, boolean)',
    'storage.foldername(text)',
    'auth.uid()'
  ]
  LOOP
    IF to_regprocedure(fn) IS NULL THEN
      missing := missing || fn || '; ';
    END IF;
  END LOOP;

  FOREACH col IN ARRAY ARRAY[
    'criminal_profiles.organization_id', 'criminal_profiles.photo_urls',
    'users.role', 'users.platform_role', 'users.organization_id',
    'organization_members.user_id', 'organization_members.organization_id',
    'organization_members.status',
    'sos_alerts.resident_id', 'sos_alerts.organization_id',
    'sos_alerts.created_at', 'sos_alerts.incident_id',
    'chat_messages.sender_id', 'chat_messages.organization_id',
    'chat_messages.created_at', 'chat_messages.text',
    'chat_messages.is_critical', 'chat_messages.visibility',
    'incidents.organization_id', 'incidents.submitted_by', 'incidents.reporter_id',
    'org_neighbours.org_id', 'org_neighbours.neighbour_org_id'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = CASE WHEN split_part(col, '.', 1) = 'storage' THEN 'storage' ELSE 'public' END
        AND table_name = split_part(col, '.', 1)
        AND column_name = split_part(col, '.', 2)
    ) THEN
      missing := missing || col || '; ';
    END IF;
  END LOOP;

  IF to_regclass('public.organizations') IS NULL
     OR to_regclass('public.suburbs') IS NULL THEN
    missing := missing || 'organizations/suburbs; ';
  END IF;

  IF missing <> '' THEN
    RAISE EXCEPTION 'security_batch_14 preconditions failed, missing: %. Nothing was changed.', missing;
  END IF;
END
$pre$;

-- =============================================================================
-- F68: foreign criminal-photo paths cannot be claimed by another watch
-- =============================================================================
-- photo_urls stores getPublicUrl() values ending in
-- /criminal-photos/criminal-profiles/{uploader uuid}/{file} (signed URLs
-- have the same suffix). Extract that object name; anything that is not a
-- criminal-photos path returns NULL and is left alone by the trigger
-- (can_read_criminal_photo only ever gates criminal-photos objects).
CREATE OR REPLACE FUNCTION public.criminal_photo_storage_path(p_url text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v text := split_part(split_part(coalesce(p_url, ''), '?', 1), '#', 1);
  pos integer;
BEGIN
  pos := position('/criminal-photos/' IN v);
  IF pos > 0 THEN
    v := substr(v, pos + char_length('/criminal-photos/'));
  ELSIF v NOT LIKE 'criminal-profiles/%' THEN
    RETURN NULL;
  END IF;
  v := replace(v, '%20', ' ');
  IF v = '' THEN
    RETURN NULL;
  END IF;
  RETURN v;
END;
$$;

REVOKE ALL ON FUNCTION public.criminal_photo_storage_path(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.criminal_photo_storage_path(text) TO authenticated, service_role;

-- True when the uploader of p_name (from the path, or p_owner_id) is a
-- non-staff user. Global/platform staff uploaders have no home watch, so
-- callers treat them like an undeterminable uploader and fall back to the
-- linked-profile-org rule (subject to the foreign-link block).
CREATE OR REPLACE FUNCTION public.criminal_photo_uploader_is_scoped(p_name text, p_owner_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users uploader
    WHERE uploader.id = coalesce(
            public.criminal_photo_uploader_id(p_name),
            public.try_uuid(p_owner_id)
          )
      AND NOT (
        public.normalized_app_role(uploader.role::text) IN ('admin', 'technical_support')
        OR coalesce(uploader.platform_role::text, '') <> ''
      )
  );
$$;

REVOKE ALL ON FUNCTION public.criminal_photo_uploader_is_scoped(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.criminal_photo_uploader_is_scoped(text, text) TO authenticated, service_role;

-- criminal_photo_uploader_in_caller_orgs, but for one explicit org: the
-- uploader's home org or an active membership is p_org_id.
CREATE OR REPLACE FUNCTION public.criminal_photo_uploader_in_org(p_name text, p_owner_id text, p_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p_org_id IS NOT NULL
     AND EXISTS (
    SELECT 1
    FROM public.users uploader
    WHERE uploader.id = coalesce(
            public.criminal_photo_uploader_id(p_name),
            public.try_uuid(p_owner_id)
          )
      AND (
        uploader.organization_id = p_org_id
        OR EXISTS (
          SELECT 1
          FROM public.organization_members om
          WHERE om.user_id = uploader.id
            AND om.status = 'active'
            AND om.organization_id = p_org_id
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION public.criminal_photo_uploader_in_org(text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.criminal_photo_uploader_in_org(text, text, uuid) TO authenticated, service_role;

-- Hardened read rule. A profile in the caller's orgs that references a
-- photo uploaded by someone scoped to another watch no longer grants the
-- caller read access. Global/platform staff keep the previous behaviour
-- (working-org scoping via current_org_ids()).
CREATE OR REPLACE FUNCTION public.can_read_criminal_photo(p_name text, p_owner_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.can_view_criminal_intelligence()
     AND (
       (
         (public.is_global_app_staff() OR public.is_platform_staff())
         AND (
           public.criminal_photo_visible_in_caller_orgs(p_name)
           OR (
             NOT EXISTS (SELECT 1 FROM public.criminal_photo_linked_org_ids(p_name))
             AND (
               public.criminal_photo_caller_is_uploader(p_name, p_owner_id)
               OR public.criminal_photo_uploader_in_caller_orgs(p_name, p_owner_id)
             )
           )
         )
       )
       OR (
         NOT (public.is_global_app_staff() OR public.is_platform_staff())
         AND (
           -- Linked from a profile in the caller's orgs AND the uploader
           -- belongs to the caller's orgs; or the uploader cannot be
           -- scoped (legacy/deleted/staff uploader) and no profile
           -- outside the caller's orgs references this object.
           (
             public.criminal_photo_visible_in_caller_orgs(p_name)
             AND (
               public.criminal_photo_uploader_in_caller_orgs(p_name, p_owner_id)
               OR (
                 NOT public.criminal_photo_uploader_is_scoped(p_name, p_owner_id)
                 AND NOT public.criminal_photo_blocked_by_other_org(p_name)
               )
             )
           )
           OR (
             -- Not on any profile yet: uploader, or intelligence viewers
             -- in the uploader's org (unchanged).
             NOT EXISTS (SELECT 1 FROM public.criminal_photo_linked_org_ids(p_name))
             AND (
               public.criminal_photo_caller_is_uploader(p_name, p_owner_id)
               OR public.criminal_photo_uploader_in_caller_orgs(p_name, p_owner_id)
             )
           )
         )
       )
     );
$$;

REVOKE ALL ON FUNCTION public.can_read_criminal_photo(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_criminal_photo(text, text) TO authenticated, service_role;

-- Write guard: only newly added criminal-photos paths are checked.
-- SECURITY INVOKER with SECURITY DEFINER helpers; direct client writes
-- only (service_role / definer RPC / migration writes pass through,
-- matching the Batch 9 trigger pattern).
CREATE OR REPLACE FUNCTION public.trg_batch14_guard_criminal_photo_urls()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  added_urls text[];
  added_url text;
  object_name text;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF coalesce(public.is_global_app_staff(), false)
     OR coalesce(public.is_platform_staff(), false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    added_urls := coalesce(NEW.photo_urls, ARRAY[]::text[]);
  ELSE
    added_urls := ARRAY(
      SELECT u FROM unnest(coalesce(NEW.photo_urls, ARRAY[]::text[])) AS u
      EXCEPT
      SELECT o FROM unnest(coalesce(OLD.photo_urls, ARRAY[]::text[])) AS o
    );
  END IF;

  IF coalesce(cardinality(added_urls), 0) = 0 THEN
    RETURN NEW;
  END IF;

  FOREACH added_url IN ARRAY added_urls LOOP
    object_name := public.criminal_photo_storage_path(added_url);
    -- Not a criminal-photos object: the storage policy never exposes it
    -- through can_read_criminal_photo, so leave it alone.
    CONTINUE WHEN object_name IS NULL;

    IF NEW.organization_id IS NULL THEN
      RAISE EXCEPTION 'forbidden: a criminal photo can only be linked to a profile in a neighbourhood watch';
    END IF;
    IF NEW.organization_id NOT IN (SELECT public.current_org_ids()) THEN
      RAISE EXCEPTION 'forbidden: criminal photo does not belong to your neighbourhood watch';
    END IF;
    -- The uploader must belong to the profile's own watch.
    IF NOT public.criminal_photo_uploader_in_org(object_name, NULL, NEW.organization_id) THEN
      RAISE EXCEPTION 'forbidden: criminal photo does not belong to your neighbourhood watch';
    END IF;
    -- The path must not already be claimed by another watch's profile.
    IF EXISTS (
      SELECT 1
      FROM public.criminal_photo_linked_org_ids(object_name) AS linked(org_id)
      WHERE linked.org_id <> NEW.organization_id
    ) THEN
      RAISE EXCEPTION 'forbidden: criminal photo does not belong to your neighbourhood watch';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_batch14_guard_criminal_photo_urls() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_batch14_guard_criminal_photo_urls() TO authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_batch14_guard_criminal_photo_urls ON public.criminal_profiles;
CREATE TRIGGER zzz_batch14_guard_criminal_photo_urls
  BEFORE INSERT OR UPDATE OF photo_urls, organization_id
  ON public.criminal_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_batch14_guard_criminal_photo_urls();


-- =============================================================================
-- F38: delete_sos_board_alert chat cleanup stays inside the alert's watch
-- =============================================================================

CREATE OR REPLACE FUNCTION public.delete_sos_board_alert(p_alert_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_alert public.sos_alerts%ROWTYPE;
  v_incident_id uuid;
  v_incident_type text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF NOT public.is_sos_history_manager() THEN
    RAISE EXCEPTION 'forbidden: admin, technical support, or neighborhood admin required';
  END IF;

  SELECT * INTO v_alert
  FROM public.sos_alerts
  WHERE id = p_alert_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SOS alert not found';
  END IF;

  IF NOT public.is_global_app_staff() AND NOT public.is_platform_staff() THEN
    IF NOT (
      v_alert.organization_id IN (SELECT public.current_org_ids())
      OR EXISTS (
        SELECT 1
        FROM public.incidents i
        WHERE i.id = v_alert.incident_id
          AND i.organization_id IN (SELECT public.current_org_ids())
      )
    ) THEN
      RAISE EXCEPTION 'forbidden: SOS is outside your neighborhood';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
  ) THEN
        DELETE FROM public.chat_messages
    WHERE organization_id = v_alert.organization_id
      AND sender_id::text = v_alert.resident_id::text
      AND created_at BETWEEN v_alert.created_at - interval '5 minutes'
                         AND v_alert.created_at + interval '5 minutes'
      AND upper(left(trim(coalesce(text, '')), 3)) = 'SOS'
      AND (coalesce(is_critical, false) IS TRUE
           OR coalesce(visibility, 'patrol') = 'patrol');
  END IF;

  v_incident_id := v_alert.incident_id;
  DELETE FROM public.sos_alerts WHERE id = p_alert_id;

  IF v_incident_id IS NULL THEN
    RETURN;
  END IF;

  SELECT type INTO v_incident_type FROM public.incidents WHERE id = v_incident_id;
  IF upper(trim(coalesce(v_incident_type, ''))) <> 'SOS' THEN
    RETURN;
  END IF;

  DELETE FROM public.profile_match_queue
  WHERE source_incident_id = v_incident_id
     OR source_evidence_id IN (
       SELECT id FROM public.incident_evidence WHERE incident_id = v_incident_id
     );
  DELETE FROM public.incident_evidence WHERE incident_id = v_incident_id;
  DELETE FROM public.incident_suspects WHERE incident_id = v_incident_id;
  DELETE FROM public.profile_incidents WHERE incident_id = v_incident_id;
  DELETE FROM public.incidents WHERE id = v_incident_id;
END;
$$;


REVOKE ALL ON FUNCTION public.delete_sos_board_alert(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_sos_board_alert(uuid) TO authenticated, service_role;


-- =============================================================================
-- F40: incident reports are intelligence-gated in report/list/resolve
-- (bodies are the latest definitions - report_community_content from
-- 20261123020000_retire_city_admin.sql, list/resolve from
-- 20261118010000_ugc_reports_incidents_suspects.sql - with only the
-- incident_report gates added)
-- =============================================================================

CREATE OR REPLACE FUNCTION public.report_community_content(
  p_content_type text,
  p_content_id uuid,
  p_reason text,
  p_details text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  org_id uuid;
  new_id uuid;
  mod_id uuid;
  post_row public.city_hub_posts;
  msg_row public.chat_messages;
  item_id uuid;
  item_owner_a text;
  item_owner_b text;
  notify_label text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_content_type IS NULL OR p_content_type NOT IN (
    'area_broadcast', 'service_listing', 'service_review',
    'city_hub_post', 'chat_message', 'user_profile',
    'incident_report', 'criminal_profile'
  ) THEN
    RAISE EXCEPTION 'this content cannot be reported yet';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN (
    'spam', 'scam', 'offensive', 'false_info', 'privacy', 'duplicate', 'other'
  ) THEN
    RAISE EXCEPTION 'please choose a reason';
  END IF;
  IF p_details IS NOT NULL AND char_length(p_details) > 1000 THEN
    RAISE EXCEPTION 'details are too long (max 1000 characters)';
  END IF;

  org_id := CASE p_content_type
    WHEN 'area_broadcast' THEN (
      SELECT b.organization_id FROM public.area_broadcasts b WHERE b.id = p_content_id
    )
    WHEN 'service_listing' THEN (
      SELECT l.organization_id FROM public.local_service_listings l WHERE l.id = p_content_id
    )
    WHEN 'service_review' THEN (
      SELECT r.organization_id FROM public.local_service_reviews r WHERE r.id = p_content_id
    )
    WHEN 'city_hub_post' THEN (
      SELECT p.author_organization_id FROM public.city_hub_posts p WHERE p.id = p_content_id
    )
    WHEN 'chat_message' THEN (
      SELECT m.organization_id FROM public.chat_messages m WHERE m.id = p_content_id
    )
    WHEN 'user_profile' THEN (
      SELECT u.organization_id
      FROM public.users u
      WHERE u.id = p_content_id
    )
    WHEN 'incident_report' THEN (
      SELECT i.organization_id FROM public.incidents i WHERE i.id = p_content_id
    )
    WHEN 'criminal_profile' THEN (
      SELECT cp.organization_id FROM public.criminal_profiles cp WHERE cp.id = p_content_id
    )
    ELSE NULL
  END;

  IF p_content_type = 'city_hub_post' THEN
    SELECT * INTO post_row FROM public.city_hub_posts WHERE id = p_content_id;
    IF post_row.id IS NULL OR post_row.status <> 'published' OR NOT public.can_view_city_hub() THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    IF post_row.hidden_at IS NOT NULL
       AND NOT public.can_moderate_resident_content(post_row.author_organization_id) THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    IF post_row.created_by_user_id = auth.uid() THEN
      RAISE EXCEPTION 'you cannot report your own content';
    END IF;
  ELSIF p_content_type = 'chat_message' THEN
    IF org_id IS NULL THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    SELECT * INTO msg_row FROM public.chat_messages WHERE id = p_content_id;
    IF msg_row.id IS NULL
       OR msg_row.organization_id NOT IN (SELECT public.current_org_ids())
       OR (msg_row.visibility = 'patrol' AND NOT public.is_chat_ops_member()) THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    IF msg_row.sender_id = auth.uid() THEN
      RAISE EXCEPTION 'you cannot report your own content';
    END IF;
  ELSIF p_content_type = 'user_profile' THEN
    IF p_content_id = auth.uid() THEN
      RAISE EXCEPTION 'you cannot report your own content';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_content_id) THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    IF org_id IS NOT NULL AND org_id IN (SELECT public.current_org_ids()) THEN
      NULL;
    ELSIF public.can_view_city_hub()
       AND EXISTS (
         SELECT 1
         FROM public.city_hub_posts p
         WHERE p.created_by_user_id = p_content_id
           AND p.status = 'published'
           AND p.hidden_at IS NULL
       ) THEN
      IF org_id IS NULL THEN
        SELECT p.author_organization_id
          INTO org_id
          FROM public.city_hub_posts p
         WHERE p.created_by_user_id = p_content_id
           AND p.status = 'published'
           AND p.hidden_at IS NULL
         ORDER BY p.created_at DESC
         LIMIT 1;
      END IF;
    ELSE
      RAISE EXCEPTION 'content not found';
    END IF;
    IF org_id IS NULL THEN
      RAISE EXCEPTION 'content not found';
    END IF;
  ELSIF p_content_type = 'incident_report' THEN
    -- Same visibility as incidents_select_org (20261118020000): watch member
    -- AND can_view_criminal_intelligence(). A resident_moderator without an
    -- intelligence role cannot view other households' incidents, so gets
    -- 'content not found' here too. (incidents_select_own also lets the
    -- submitter read it, but they cannot report their own.)
    SELECT i.id, i.submitted_by::text, i.reporter_id::text
      INTO item_id, item_owner_a, item_owner_b
      FROM public.incidents i
     WHERE i.id = p_content_id;
    IF item_id IS NULL
       OR org_id IS NULL
       OR org_id NOT IN (SELECT public.current_org_ids())
       OR NOT public.can_view_criminal_intelligence() THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    IF item_owner_a = auth.uid()::text OR item_owner_b = auth.uid()::text THEN
      RAISE EXCEPTION 'you cannot report your own content';
    END IF;
  ELSIF p_content_type = 'criminal_profile' THEN
    -- Same visibility as criminal_profiles_select_org (20261117020000):
    -- same watch AND an intelligence role. Residents get 'not found'.
    SELECT cp.id, cp.created_by::text
      INTO item_id, item_owner_a
      FROM public.criminal_profiles cp
     WHERE cp.id = p_content_id;
    IF item_id IS NULL
       OR org_id IS NULL
       OR org_id NOT IN (SELECT public.current_org_ids())
       OR NOT public.can_view_criminal_intelligence() THEN
      RAISE EXCEPTION 'content not found';
    END IF;
    IF item_owner_a = auth.uid()::text THEN
      RAISE EXCEPTION 'you cannot report your own content';
    END IF;
  ELSIF org_id IS NULL OR org_id NOT IN (SELECT public.current_org_ids()) THEN
    -- Existing adjacent-org exception for local services. Cross-org failure is 'not found'.
    IF p_content_type = 'service_listing'
       AND public.can_access_service_listing(p_content_id) THEN
      NULL;
    ELSIF p_content_type = 'service_review' AND EXISTS (
      SELECT 1
      FROM public.local_service_reviews r
      WHERE r.id = p_content_id
        AND public.can_access_service_listing(r.listing_id)
    ) THEN
      NULL;
    ELSE
      RAISE EXCEPTION 'content not found';
    END IF;
  END IF;

  IF (
    SELECT count(*) FROM public.community_content_reports r
    WHERE r.reporter_user_id = auth.uid() AND r.created_at > now() - interval '24 hours'
  ) >= 10 THEN
    RAISE EXCEPTION 'too many reports today';
  END IF;

  INSERT INTO public.community_content_reports (
    organization_id, content_type, content_id, reporter_user_id, reason, details
  )
  VALUES (org_id, p_content_type, p_content_id, auth.uid(), p_reason, nullif(trim(p_details), ''))
  ON CONFLICT DO NOTHING
  RETURNING id INTO new_id;

  IF new_id IS NULL THEN
    RAISE EXCEPTION 'you have already reported this';
  END IF;

  notify_label := CASE p_content_type
    WHEN 'criminal_profile' THEN 'suspect profile'
    ELSE replace(p_content_type, '_', ' ')
  END;

  FOR mod_id IN
    SELECT DISTINCT g.user_id FROM public.org_capability_grants g
    WHERE g.organization_id = org_id
      AND g.capability = 'resident_moderator'
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND g.user_id <> auth.uid()
      -- Suspect-profile reports only go to moderators who may read suspect profiles.
      AND (
        p_content_type <> 'criminal_profile'
        OR EXISTS (
          SELECT 1 FROM public.users mu
          WHERE mu.id = g.user_id
            AND public.normalized_app_role(mu.role::text) IN (
              'volunteer', 'patroller', 'investigator', 'committee', 'nw_admin',
              'admin', 'technical_support', 'security_admin'
            )
        )
      )
  LOOP
    PERFORM public.notify_app_user(
      mod_id, 'moderation', 'New report to review',
      notify_label || ' - ' || replace(p_reason, '_', ' '),
      '/resident/moderate'
    );
  END LOOP;

  RETURN new_id;
END;
$$;


CREATE OR REPLACE FUNCTION public.list_community_reports(p_status text DEFAULT 'open')
RETURNS TABLE (
  content_type text,
  content_id uuid,
  report_ids uuid[],
  report_count integer,
  reasons text[],
  details text[],
  status text,
  first_reported_at timestamptz,
  last_reported_at timestamptz,
  headline text,
  body_preview text,
  author_name text,
  author_badge text,
  content_hidden_at timestamptz,
  can_hide boolean,
  reporter_ids uuid[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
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
    r.content_type,
    r.content_id,
    array_agg(r.id ORDER BY r.created_at),
    count(*)::integer,
    array_agg(DISTINCT r.reason),
    array_remove(array_agg(r.details ORDER BY r.created_at), NULL),
    st,
    min(r.created_at),
    max(r.created_at),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN coalesce(nullif(trim(b.headline), ''), 'Neighbourhood notice')
        WHEN r.content_type = 'service_listing' THEN coalesce(nullif(trim(sl.title), ''), 'Service listing')
        WHEN r.content_type = 'service_review' THEN 'Service review'
        WHEN r.content_type = 'city_hub_post' THEN coalesce(nullif(trim(hp.title), ''), 'City Hub post')
        WHEN r.content_type = 'chat_message' THEN 'Chat message'
        WHEN r.content_type = 'user_profile' THEN coalesce(nullif(trim(tu.full_name), ''), 'Member')
        WHEN r.content_type = 'incident_report' THEN
          CASE
            WHEN inc.id IS NULL THEN 'Incident report (no longer available)'
            ELSE 'Incident report: ' || coalesce(nullif(trim(inc.type::text), ''), 'incident')
          END
        WHEN r.content_type = 'criminal_profile' THEN
          CASE
            WHEN cp.id IS NULL THEN 'Suspect profile (no longer available)'
            ELSE coalesce(nullif(trim(cp.primary_name::text), ''), 'Suspect profile')
          END
        ELSE NULL
      END
    ),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN left(b.body, 280)
        WHEN r.content_type = 'service_listing' THEN left(sl.description, 280)
        WHEN r.content_type = 'service_review' THEN left(sr.body, 280)
        WHEN r.content_type = 'city_hub_post' THEN left(hp.content, 280)
        WHEN r.content_type = 'chat_message' THEN
          CASE
            WHEN cm.visibility = 'patrol' AND NOT public.is_chat_ops_member() THEN 'Preview hidden'
            ELSE left(cm.text, 280)
          END
        WHEN r.content_type = 'user_profile' THEN NULL
        WHEN r.content_type = 'incident_report' AND inc.id IS NOT NULL THEN left(inc.description::text, 280)
        WHEN r.content_type = 'criminal_profile' AND cp.id IS NOT NULL THEN nullif(concat_ws(', ',
          'Status: ' || nullif(trim(cp.status::text), ''),
          'Risk: ' || nullif(trim(cp.risk_level::text), '')
        ), '')
        ELSE NULL
      END
    ),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN coalesce(nullif(trim(u.full_name), ''), 'Neighbourhood watch')
        WHEN r.content_type = 'service_listing' THEN coalesce(nullif(trim(slu.full_name), ''), 'Neighbour')
        WHEN r.content_type = 'service_review' THEN coalesce(nullif(trim(sru.full_name), ''), 'Neighbour')
        WHEN r.content_type = 'city_hub_post' THEN coalesce(nullif(trim(pu.full_name), ''), 'Author')
        WHEN r.content_type = 'chat_message' THEN coalesce(
          nullif(trim(cm.sender_name), ''),
          nullif(trim(smu.full_name), ''),
          'Sender'
        )
        WHEN r.content_type = 'user_profile' THEN coalesce(nullif(trim(tu.full_name), ''), 'Member')
        WHEN r.content_type = 'incident_report' AND inc.id IS NOT NULL THEN
          CASE
            WHEN coalesce(inc.is_anonymous_tip, false) THEN 'Anonymous tip'
            ELSE coalesce(nullif(trim(inc.submitted_by_name::text), ''), nullif(trim(incu.full_name), ''), 'Reporter')
          END
        WHEN r.content_type = 'criminal_profile' AND cp.id IS NOT NULL THEN
          coalesce(nullif(trim(cpu.full_name), ''), 'Creator')
        ELSE NULL
      END
    ),
    max(b.author_badge),
    max(
      CASE
        WHEN r.content_type = 'area_broadcast' THEN b.hidden_at
        WHEN r.content_type = 'service_listing' AND sl.status IN ('hidden', 'removed') THEN sl.moderated_at
        WHEN r.content_type = 'service_review' AND sr.status = 'hidden' THEN sr.updated_at
        WHEN r.content_type = 'city_hub_post' THEN hp.hidden_at
        ELSE NULL
      END
    ),
    bool_or(
      (r.content_type = 'area_broadcast' AND b.id IS NOT NULL
        AND (public.is_area_broadcast_staff() OR b.author_badge IS NOT NULL))
      OR (r.content_type = 'service_listing' AND sl.id IS NOT NULL)
      OR (r.content_type = 'service_review' AND sr.id IS NOT NULL)
      OR (r.content_type = 'city_hub_post' AND hp.id IS NOT NULL
        AND hp.status = 'published' AND hp.hidden_at IS NULL)
    ),
    CASE WHEN is_staff THEN array_remove(array_agg(r.reporter_user_id), NULL) ELSE NULL END
  FROM public.community_content_reports r
  LEFT JOIN public.area_broadcasts b
    ON r.content_type = 'area_broadcast' AND b.id = r.content_id AND b.organization_id = r.organization_id
  LEFT JOIN public.users u ON u.id = b.author_id
  LEFT JOIN public.local_service_listings sl
    ON r.content_type = 'service_listing' AND sl.id = r.content_id AND sl.organization_id = r.organization_id
  LEFT JOIN public.users slu ON slu.id = sl.owner_user_id
  LEFT JOIN public.local_service_reviews sr
    ON r.content_type = 'service_review' AND sr.id = r.content_id AND sr.organization_id = r.organization_id
  LEFT JOIN public.users sru ON sru.id = sr.reviewer_user_id
  LEFT JOIN public.city_hub_posts hp
    ON r.content_type = 'city_hub_post' AND hp.id = r.content_id AND hp.author_organization_id = r.organization_id
  LEFT JOIN public.users pu ON pu.id = hp.created_by_user_id
  LEFT JOIN public.chat_messages cm
    ON r.content_type = 'chat_message' AND cm.id = r.content_id AND cm.organization_id = r.organization_id
  LEFT JOIN public.users smu ON smu.id = cm.sender_id
  LEFT JOIN public.users tu
    ON r.content_type = 'user_profile' AND tu.id = r.content_id
  LEFT JOIN public.incidents inc
    ON r.content_type = 'incident_report' AND inc.id = r.content_id AND inc.organization_id = r.organization_id
  LEFT JOIN public.users incu
    ON inc.id IS NOT NULL AND incu.id::text = coalesce(inc.submitted_by::text, inc.reporter_id::text)
  LEFT JOIN public.criminal_profiles cp
    ON r.content_type = 'criminal_profile' AND cp.id = r.content_id AND cp.organization_id = r.organization_id
  LEFT JOIN public.users cpu
    ON cp.id IS NOT NULL AND cpu.id::text = cp.created_by::text
  WHERE r.organization_id = org_id
    AND r.status = st
    -- Suspect-profile and incident reports are listed only to moderators who
    -- may read suspect profiles / incidents (can_view_criminal_intelligence).
    AND (r.content_type <> 'criminal_profile' OR public.can_view_criminal_intelligence())
    AND (r.content_type <> 'incident_report' OR public.can_view_criminal_intelligence())
  GROUP BY r.content_type, r.content_id
  ORDER BY max(r.created_at) DESC
  LIMIT 100;
END;
$$;


CREATE OR REPLACE FUNCTION public.resolve_community_report(
  p_report_id uuid,
  p_status text,
  p_note text DEFAULT NULL,
  p_hide_content boolean DEFAULT false
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
  IF NOT public.can_moderate_resident_content(r.organization_id) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF r.content_type = 'criminal_profile' AND NOT public.can_view_criminal_intelligence() THEN
    RAISE EXCEPTION 'report not found';
  END IF;
  IF r.content_type = 'incident_report' AND NOT public.can_view_criminal_intelligence() THEN
    RAISE EXCEPTION 'report not found';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('actioned', 'dismissed') THEN
    RAISE EXCEPTION 'status must be actioned or dismissed';
  END IF;
  IF cleaned_note IS NOT NULL AND char_length(cleaned_note) > 1000 THEN
    RAISE EXCEPTION 'note is too long';
  END IF;
  IF r.status <> 'open' THEN
    RAISE EXCEPTION 'report already handled';
  END IF;

  IF coalesce(p_hide_content, false) THEN
    IF r.content_type = 'area_broadcast' THEN
      PERFORM public.hide_area_broadcast(r.content_id, left(cleaned_note, 300));
    ELSIF r.content_type = 'service_listing' THEN
      PERFORM public.set_service_listing_status(r.content_id, 'hidden', left(coalesce(cleaned_note, 'Reported'), 300));
    ELSIF r.content_type = 'service_review' THEN
      PERFORM public.hide_service_review(r.content_id, left(coalesce(cleaned_note, 'Reported'), 300));
    ELSIF r.content_type = 'city_hub_post' THEN
      UPDATE public.city_hub_posts
      SET hidden_at = now(),
          hidden_by = auth.uid(),
          hidden_reason = left(coalesce(cleaned_note, 'Reported'), 300)
      WHERE id = r.content_id
        AND hidden_at IS NULL;
    ELSE
      RAISE EXCEPTION 'this content cannot be hidden yet';
    END IF;
  END IF;

  UPDATE public.community_content_reports
  SET status = p_status, handled_by = auth.uid(), handled_at = now(), resolution_note = cleaned_note
  WHERE content_type = r.content_type
    AND content_id = r.content_id
    AND organization_id = r.organization_id
    AND status = 'open';
  GET DIAGNOSTICS n = ROW_COUNT;

  PERFORM public.write_staff_activity(
    'content_report_resolved',
    jsonb_build_object(
      'content_type', r.content_type,
      'content_id', r.content_id,
      'status', p_status,
      'reports', n,
      'hidden', coalesce(p_hide_content, false),
      'note', cleaned_note
    ) || CASE WHEN NOT public.can_moderate_incidents()
              THEN jsonb_build_object('capability', 'resident_moderator')
              ELSE '{}'::jsonb END,
    auth.uid(),
    r.organization_id
  );

  RETURN n;
END;
$$;


REVOKE ALL ON FUNCTION public.report_community_content(text, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_community_content(text, uuid, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.list_community_reports(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_community_reports(text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.resolve_community_report(uuid, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_community_report(uuid, text, text, boolean) TO authenticated, service_role;

-- =============================================================================
-- F46: neighbour links require BOTH watches to link each other
-- =============================================================================
-- A neighbour is active only when both edges exist. Existing approved
-- pairs already have both rows, so this changes nothing for them.
CREATE OR REPLACE FUNCTION public.direct_neighbour_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT n.neighbour_org_id
  FROM public.org_neighbours n
  WHERE n.org_id IN (SELECT public.current_org_ids())
    AND n.neighbour_org_id <> n.org_id
    AND n.neighbour_org_id NOT IN (SELECT public.current_org_ids())
    AND EXISTS (
      SELECT 1
      FROM public.org_neighbours reverse_edge
      WHERE reverse_edge.org_id = n.neighbour_org_id
        AND reverse_edge.neighbour_org_id = n.org_id
    );
$$;

REVOKE ALL ON FUNCTION public.direct_neighbour_org_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.direct_neighbour_org_ids() TO authenticated, service_role;

-- Only the caller's own outgoing edge is ever inserted or deleted. The
-- other watch becomes a neighbour (listings visible) only after it adds
-- its own edge back; removing our edge ends mutual visibility at once
-- without touching the other watch's row.
CREATE OR REPLACE FUNCTION public.set_org_neighbour(p_neighbour_org_id uuid, p_enabled boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  home_org uuid := public.working_organization_id();
  neighbour public.organizations;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF home_org IS NULL OR NOT public.can_manage_org_capabilities(home_org) THEN
    RAISE EXCEPTION 'not found';
  END IF;
  IF p_neighbour_org_id IS NULL OR p_neighbour_org_id = home_org THEN
    RAISE EXCEPTION 'not found';
  END IF;
  SELECT * INTO neighbour
  FROM public.organizations
  WHERE id = p_neighbour_org_id
    AND type = 'nw_group'
    AND status = 'active';
  IF neighbour.id IS NULL THEN
    RAISE EXCEPTION 'not found';
  END IF;

  IF coalesce(p_enabled, false) THEN
    INSERT INTO public.org_neighbours (org_id, neighbour_org_id, created_by)
    VALUES (home_org, p_neighbour_org_id, auth.uid())
    ON CONFLICT (org_id, neighbour_org_id) DO NOTHING;
  ELSE
    DELETE FROM public.org_neighbours n
    WHERE n.org_id = home_org
      AND n.neighbour_org_id = p_neighbour_org_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.set_org_neighbour(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_org_neighbour(uuid, boolean) TO authenticated, service_role;

-- Outgoing links for this watch, with neighbour_enabled = the other
-- watch has linked back (mutual). A false neighbour_enabled is a pending
-- request: no listings are shared in either direction yet.
DROP FUNCTION IF EXISTS public.list_my_org_neighbours();
CREATE FUNCTION public.list_my_org_neighbours()
RETURNS TABLE (
  organization_id uuid,
  organization_name text,
  suburb_name text,
  neighbour_enabled boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  RETURN QUERY
  SELECT
    o.id,
    o.name,
    COALESCE(s.name, o.name),
    EXISTS (
      SELECT 1
      FROM public.org_neighbours reverse_edge
      WHERE reverse_edge.org_id = n.neighbour_org_id
        AND reverse_edge.neighbour_org_id = n.org_id
    )
  FROM public.org_neighbours n
  JOIN public.organizations o ON o.id = n.neighbour_org_id
  LEFT JOIN public.suburbs s ON s.id = o.primary_suburb_id
  WHERE n.org_id IN (SELECT public.current_org_ids())
    AND n.org_id = COALESCE(public.working_organization_id(), n.org_id)
  ORDER BY COALESCE(s.name, o.name), o.name;
END;
$$;

REVOKE ALL ON FUNCTION public.list_my_org_neighbours() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_my_org_neighbours() TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- Verification ------------------------------------------------------------------
-- =============================================================================
DO $verify$
DECLARE
  problems text := '';
  fn_def text;
BEGIN
  -- F68
  fn_def := pg_get_functiondef('public.can_read_criminal_photo(text, text)'::regprocedure);
  IF fn_def IS NULL
     OR fn_def NOT LIKE '%criminal_photo_uploader_in_caller_orgs%'
     OR fn_def NOT LIKE '%criminal_photo_uploader_is_scoped%'
     OR fn_def NOT LIKE '%criminal_photo_blocked_by_other_org%' THEN
    problems := problems || 'F68 can_read_criminal_photo not hardened; ';
  END IF;
  IF to_regprocedure('public.criminal_photo_storage_path(text)') IS NULL
     OR to_regprocedure('public.criminal_photo_uploader_in_org(text, text, uuid)') IS NULL
     OR to_regprocedure('public.criminal_photo_uploader_is_scoped(text, text)') IS NULL THEN
    problems := problems || 'F68 helpers missing; ';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = 'criminal_profiles'
                   AND t.tgname = 'zzz_batch14_guard_criminal_photo_urls' AND NOT t.tgisinternal) THEN
    problems := problems || 'F68 criminal_profiles photo_urls trigger missing; ';
  END IF;

  -- F38
  fn_def := pg_get_functiondef('public.delete_sos_board_alert(uuid)'::regprocedure);
  IF fn_def IS NULL
     OR fn_def NOT LIKE '%organization_id = v_alert.organization_id%'
     OR fn_def NOT LIKE '%is_critical%' THEN
    problems := problems || 'F38 delete_sos_board_alert chat delete not org-scoped; ';
  END IF;

  -- F40
  fn_def := pg_get_functiondef('public.list_community_reports(text)'::regprocedure);
  IF fn_def IS NULL
     OR fn_def NOT LIKE '%Preview hidden%'
     OR fn_def NOT LIKE '%''incident_report'' OR public.can_view_criminal_intelligence()%' THEN
    problems := problems || 'F40 list_community_reports incident gate missing; ';
  END IF;
  fn_def := pg_get_functiondef('public.report_community_content(text, uuid, text, text)'::regprocedure);
  IF fn_def IS NULL
     OR fn_def NOT LIKE '%''incident_report'' THEN%'
     OR fn_def NOT LIKE '%NOT public.can_view_criminal_intelligence()%' THEN
    problems := problems || 'F40 report_community_content incident branch not gated; ';
  END IF;
  fn_def := pg_get_functiondef('public.resolve_community_report(uuid, text, text, boolean)'::regprocedure);
  IF fn_def IS NULL
     OR fn_def NOT LIKE '%''incident_report'' AND NOT public.can_view_criminal_intelligence()%' THEN
    problems := problems || 'F40 resolve_community_report incident gate missing; ';
  END IF;

  -- F46
  fn_def := pg_get_functiondef('public.set_org_neighbour(uuid, boolean)'::regprocedure);
  IF fn_def IS NULL OR fn_def LIKE '%VALUES (p_neighbour_org_id, home_org%' THEN
    problems := problems || 'F46 set_org_neighbour still inserts the peer edge; ';
  END IF;
  fn_def := pg_get_functiondef('public.direct_neighbour_org_ids()'::regprocedure);
  IF fn_def IS NULL
     OR fn_def NOT LIKE '%reverse_edge%'
     OR fn_def NOT LIKE '%neighbour_org_id = n.org_id%' THEN
    problems := problems || 'F46 direct_neighbour_org_ids does not require both edges; ';
  END IF;
  fn_def := pg_get_functiondef('public.list_my_org_neighbours()'::regprocedure);
  IF fn_def IS NULL OR fn_def NOT LIKE '%neighbour_enabled%' THEN
    problems := problems || 'F46 list_my_org_neighbours missing neighbour_enabled; ';
  END IF;

  IF has_function_privilege('anon', 'public.can_read_criminal_photo(text, text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.delete_sos_board_alert(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.list_community_reports(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.set_org_neighbour(uuid, boolean)', 'EXECUTE') THEN
    problems := problems || 'anon can execute batch14 RPCs; ';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.can_read_criminal_photo(text, text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.delete_sos_board_alert(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.list_community_reports(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.set_org_neighbour(uuid, boolean)', 'EXECUTE') THEN
    problems := problems || 'authenticated cannot execute batch14 RPCs; ';
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'security_batch_14 verification failed: %', problems;
  END IF;

  RAISE NOTICE 'OK: security_batch_14_final_guards verified (F68, F38, F40, F46)';
END
$verify$;

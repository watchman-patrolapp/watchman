// Security Batch 14 (F68, F38, F40, F46) PGlite isolation tests.
// NOT a migration: builds a minimal stub schema (auth.uid, storage.foldername,
// users/organizations/memberships, criminal_profiles, sos/chat, incidents,
// community reports, org_neighbours and faithful copies of the helper
// functions the migration calls), applies
// platform/supabase/migrations/20261212140000_security_batch_14_final_guards.sql
// TWICE (idempotency), then impersonates users and checks:
//   F68  watch B cannot link watch A's criminal photo (trigger), B cannot
//        read it even with a forced legacy foreign link, A still can, a
//        legit own-watch link by A works, and legacy rows are untouched by
//        unrelated updates / unchanged photo_urls.
//   F38  deleting an SOS alert in watch A deletes A's SOS chat row but
//        leaves watch B's SOS chat (same sender/time) and non-SOS /
//        resident-channel rows in A intact.
//   F40  a resident_moderator without an intelligence role gets 0
//        incident_report rows from list_community_reports and cannot
//        report another household's incident; an intelligence user can.
//   F46  nw_admin of A enabling B creates ONLY the A->B edge (B's listings
//        stay hidden until B enables A); once both enable, they are mutual
//        neighbours; A disabling removes only its own edge and mutual
//        visibility ends for both sides.
//
// Run:
//   cd platform/supabase/tests
//   npm install --no-save @electric-sql/pglite
//   node security_batch_14_final_guards_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationPath = path.join(
  here,
  "../migrations/20261212140000_security_batch_14_final_guards.sql"
);
const migrationSql = readFileSync(migrationPath, "utf8");

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;

CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid
$$;

CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, public boolean NOT NULL DEFAULT false);
CREATE TABLE storage.objects (bucket_id text, name text, owner_id text);
CREATE OR REPLACE FUNCTION storage.foldername(p_name text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN cardinality(string_to_array(coalesce(p_name,''), '/')) > 1
    THEN (string_to_array(p_name, '/'))[1:cardinality(string_to_array(p_name, '/'))-1]
    ELSE ARRAY[]::text[] END
$$;
INSERT INTO storage.buckets VALUES ('criminal-photos', false);

CREATE TABLE public.users (
  id uuid PRIMARY KEY, role text, platform_role text,
  organization_id uuid, active_organization_id uuid, full_name text
);
CREATE TABLE public.organizations (
  id uuid PRIMARY KEY, name text, type text, status text, primary_suburb_id uuid
);
CREATE TABLE public.suburbs (id uuid PRIMARY KEY, name text);
CREATE TABLE public.organization_members (
  organization_id uuid NOT NULL, user_id uuid NOT NULL,
  member_role text, status text, joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE public.org_capability_grants (
  organization_id uuid NOT NULL, user_id uuid NOT NULL, capability text NOT NULL,
  revoked_at timestamptz, expires_at timestamptz,
  PRIMARY KEY (organization_id, user_id, capability)
);
CREATE TABLE public.criminal_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid, created_by text, primary_name text,
  status text, risk_level text, photo_urls text[] NOT NULL DEFAULT '{}'
);
CREATE TABLE public.sos_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resident_id uuid NOT NULL, organization_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), incident_id uuid
);
CREATE TABLE public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, sender_id uuid NOT NULL, sender_name text,
  text text, visibility text NOT NULL DEFAULT 'patrol',
  is_critical boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid, submitted_by text, reporter_id text,
  submitted_by_name text, type text, description text,
  is_anonymous_tip boolean NOT NULL DEFAULT false
);
CREATE TABLE public.community_content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, content_type text NOT NULL, content_id uuid NOT NULL,
  reporter_user_id uuid NOT NULL, reason text NOT NULL, details text,
  status text NOT NULL DEFAULT 'open', handled_by uuid, handled_at timestamptz,
  resolution_note text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reporter_user_id, content_type, content_id)
);
CREATE TABLE public.area_broadcasts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  headline text, body text, author_id uuid, author_badge text, hidden_at timestamptz
);
CREATE TABLE public.local_service_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  title text, description text, owner_user_id uuid, status text, moderated_at timestamptz
);
CREATE TABLE public.local_service_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  listing_id uuid, reviewer_user_id uuid, body text, status text, updated_at timestamptz
);
CREATE TABLE public.city_hub_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author_organization_id uuid,
  title text, content text, created_by_user_id uuid, status text,
  hidden_at timestamptz, hidden_by uuid, hidden_reason text
);
CREATE TABLE public.profile_match_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_incident_id uuid, source_evidence_id uuid
);
CREATE TABLE public.incident_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), incident_id uuid
);
CREATE TABLE public.incident_suspects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), incident_id uuid
);
CREATE TABLE public.profile_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), incident_id uuid
);
CREATE TABLE public.org_neighbours (
  org_id uuid NOT NULL REFERENCES public.organizations (id) ON DELETE CASCADE,
  neighbour_org_id uuid NOT NULL REFERENCES public.organizations (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  PRIMARY KEY (org_id, neighbour_org_id),
  CONSTRAINT org_neighbours_no_self CHECK (org_id <> neighbour_org_id)
);

-- Faithful stubs of helpers the migration calls (latest definitions).
CREATE OR REPLACE FUNCTION public.is_global_app_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
    AND lower(trim(u.role::text)) IN ('admin', 'technical_support'))
$$;
CREATE OR REPLACE FUNCTION public.is_platform_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
    AND u.platform_role IN ('platform_owner', 'platform_ops', 'platform_support'))
$$;
CREATE OR REPLACE FUNCTION public.normalized_app_role(p_role text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE replace(lower(trim(coalesce(p_role, ''))), '-', '_')
    WHEN 'patrol' THEN 'patroller'
    WHEN 'user' THEN 'resident'
    ELSE replace(lower(trim(coalesce(p_role, ''))), '-', '_') END
$$;
CREATE OR REPLACE FUNCTION public.current_org_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT o.id FROM public.organizations o
    WHERE public.is_global_app_staff() OR public.is_platform_staff()
  UNION
  SELECT om.organization_id FROM public.organization_members om
    WHERE om.user_id = auth.uid() AND om.status = 'active'
  UNION
  SELECT u.organization_id FROM public.users u
    WHERE u.id = auth.uid() AND u.organization_id IS NOT NULL
$$;
CREATE OR REPLACE FUNCTION public.working_organization_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.active_organization_id FROM public.users u WHERE u.id = auth.uid()
$$;
CREATE OR REPLACE FUNCTION public.try_uuid(p_text text) RETURNS uuid
LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
BEGIN
  RETURN p_text::uuid;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION public.can_view_criminal_intelligence() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff()
      OR EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = auth.uid()
          AND public.normalized_app_role(u.role::text) IN (
            'volunteer','patroller','investigator','committee','nw_admin',
            'admin','technical_support','security_admin'))
$$;
CREATE OR REPLACE FUNCTION public.can_moderate_incidents() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN (
          'admin','technical_support','nw_admin','committee'))
$$;
CREATE OR REPLACE FUNCTION public.can_moderate_resident_content(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(p_org_id, public.working_organization_id()) IN (SELECT public.current_org_ids())
    AND (public.can_moderate_incidents()
      OR EXISTS (SELECT 1 FROM public.org_capability_grants g
        WHERE g.organization_id = coalesce(p_org_id, public.working_organization_id())
          AND g.user_id = auth.uid()
          AND g.capability = 'resident_moderator'
          AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())))
$$;
CREATE OR REPLACE FUNCTION public.can_manage_org_capabilities(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p_org_id IS NOT NULL AND (
    public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') = 'nw_admin'
        AND (cu.organization_id = p_org_id OR EXISTS (
          SELECT 1 FROM public.organization_members om
          WHERE om.user_id = cu.id AND om.organization_id = p_org_id
            AND om.status = 'active' AND om.member_role = 'nw_admin')))
    OR EXISTS (SELECT 1 FROM public.organization_members om
      WHERE om.user_id = auth.uid() AND om.organization_id = p_org_id
        AND om.status = 'active' AND om.member_role IN ('nw_admin','committee')))
$$;
CREATE OR REPLACE FUNCTION public.can_view_city_hub() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL
$$;
CREATE OR REPLACE FUNCTION public.is_chat_ops_member() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN (
          'admin','technical_support','nw_admin','committee','patroller','volunteer','investigator','security_admin'))
$$;
CREATE OR REPLACE FUNCTION public.is_area_broadcast_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
$$;
CREATE OR REPLACE FUNCTION public.can_access_service_listing(p_listing_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT false
$$;
CREATE OR REPLACE FUNCTION public.notify_app_user(
  p_user_id uuid, p_kind text, p_title text, p_body text, p_path text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;
CREATE OR REPLACE FUNCTION public.write_staff_activity(
  p_action text, p_detail jsonb, p_user_id uuid DEFAULT NULL, p_org_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;
CREATE OR REPLACE FUNCTION public.hide_area_broadcast(p_id uuid, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;
CREATE OR REPLACE FUNCTION public.set_service_listing_status(
  p_id uuid, p_status text, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;
CREATE OR REPLACE FUNCTION public.hide_service_review(p_id uuid, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;

-- Criminal-photo helpers (faithful copies of 20261021005000 bodies).
CREATE OR REPLACE FUNCTION public.criminal_photo_uploader_id(p_name text)
RETURNS uuid LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE
    WHEN (storage.foldername(p_name))[1] = 'criminal-profiles'
      THEN public.try_uuid((storage.foldername(p_name))[2])
    ELSE NULL END
$$;
CREATE OR REPLACE FUNCTION public.criminal_photo_url_matches(p_url text, p_name text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT p_url IS NOT NULL AND p_name IS NOT NULL AND btrim(p_name) <> ''
     AND (split_part(p_url, '?', 1) = p_name
       OR right(split_part(p_url, '?', 1), char_length(p_name) + 1) = '/' || p_name
       OR right(split_part(p_url, '?', 1), char_length(replace(p_name, ' ', '%20')) + 1) = '/' || replace(p_name, ' ', '%20'))
$$;
CREATE OR REPLACE FUNCTION public.criminal_photo_linked_org_ids(p_name text)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT cp.organization_id FROM public.criminal_profiles cp
  WHERE cp.organization_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(coalesce(cp.photo_urls, ARRAY[]::text[])) AS photo_url
      WHERE public.criminal_photo_url_matches(photo_url, p_name))
$$;
CREATE OR REPLACE FUNCTION public.criminal_photo_visible_in_caller_orgs(p_name text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.criminal_photo_linked_org_ids(p_name) AS linked(org_id)
    WHERE linked.org_id IN (SELECT public.current_org_ids()))
$$;
CREATE OR REPLACE FUNCTION public.criminal_photo_blocked_by_other_org(p_name text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.criminal_photo_linked_org_ids(p_name) AS linked(org_id)
    WHERE linked.org_id NOT IN (SELECT public.current_org_ids()))
$$;
CREATE OR REPLACE FUNCTION public.criminal_photo_caller_is_uploader(p_name text, p_owner_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL AND (
       (p_owner_id IS NOT NULL AND p_owner_id = auth.uid()::text)
       OR public.criminal_photo_uploader_id(p_name) = auth.uid())
$$;
CREATE OR REPLACE FUNCTION public.criminal_photo_uploader_in_caller_orgs(p_name text, p_owner_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users uploader
    WHERE uploader.id = coalesce(public.criminal_photo_uploader_id(p_name), public.try_uuid(p_owner_id))
      AND ((uploader.organization_id IS NOT NULL
            AND uploader.organization_id IN (SELECT public.current_org_ids()))
        OR EXISTS (SELECT 1 FROM public.organization_members om
          WHERE om.user_id = uploader.id AND om.status = 'active'
            AND om.organization_id IN (SELECT public.current_org_ids()))))
$$;
CREATE OR REPLACE FUNCTION public.can_read_criminal_photo(p_name text, p_owner_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.can_view_criminal_intelligence() AND (
       public.criminal_photo_visible_in_caller_orgs(p_name)
       OR (NOT EXISTS (SELECT 1 FROM public.criminal_photo_linked_org_ids(p_name))
         AND (public.criminal_photo_caller_is_uploader(p_name, p_owner_id)
           OR public.criminal_photo_uploader_in_caller_orgs(p_name, p_owner_id))))
$$;
CREATE OR REPLACE FUNCTION public.is_sos_history_manager() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN ('admin','technical_support','nw_admin'))
$$;
CREATE OR REPLACE FUNCTION public.delete_sos_board_alert(p_alert_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;
CREATE OR REPLACE FUNCTION public.report_community_content(
  p_content_type text, p_content_id uuid, p_reason text, p_details text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN RETURN NULL; END;
$$;
CREATE OR REPLACE FUNCTION public.list_community_reports(p_status text DEFAULT 'open')
RETURNS TABLE (
  content_type text, content_id uuid, report_ids uuid[], report_count integer,
  reasons text[], details text[], status text, first_reported_at timestamptz,
  last_reported_at timestamptz, headline text, body_preview text,
  author_name text, author_badge text, content_hidden_at timestamptz,
  can_hide boolean, reporter_ids uuid[]
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN RETURN; END;
$$;
CREATE OR REPLACE FUNCTION public.resolve_community_report(
  p_report_id uuid, p_status text, p_note text DEFAULT NULL, p_hide_content boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN RETURN 0; END;
$$;
CREATE OR REPLACE FUNCTION public.direct_neighbour_org_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT n.neighbour_org_id FROM public.org_neighbours n
  WHERE n.org_id IN (SELECT public.current_org_ids())
$$;
CREATE OR REPLACE FUNCTION public.is_direct_neighbour_org(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p_org_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.direct_neighbour_org_ids() d WHERE d = p_org_id)
$$;
CREATE OR REPLACE FUNCTION public.list_my_org_neighbours()
RETURNS TABLE (organization_id uuid, organization_name text, suburb_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN RETURN; END;
$$;
CREATE OR REPLACE FUNCTION public.list_org_neighbour_candidates()
RETURNS TABLE (organization_id uuid, organization_name text, suburb_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN RETURN; END;
$$;
CREATE OR REPLACE FUNCTION public.set_org_neighbour(p_neighbour_org_id uuid, p_enabled boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN END;
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;
GRANT USAGE ON SCHEMA auth, storage TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC;
`;

const ids = {
  orgA: "11111111-1111-1111-1111-111111111111",
  orgB: "22222222-2222-2222-2222-222222222222",
  uploaderA: "a0000000-0000-0000-0000-000000000001",
  intelA: "a0000000-0000-0000-0000-000000000002",
  intelB: "b0000000-0000-0000-0000-000000000002",
  residentModA: "a0000000-0000-0000-0000-000000000003",
  victimA: "a0000000-0000-0000-0000-000000000004",
  nwAdminA: "a0000000-0000-0000-0000-000000000005",
  nwAdminB: "b0000000-0000-0000-0000-000000000005",
  incidentA: "c0000000-0000-0000-0000-000000000001",
  sosAlertA: "d0000000-0000-0000-0000-000000000001",
  chatSosA: "d0000000-0000-0000-0000-000000000002",
  chatSosB: "d0000000-0000-0000-0000-000000000003",
  chatHelloA: "d0000000-0000-0000-0000-000000000004",
  chatResidentSosA: "d0000000-0000-0000-0000-000000000005",
};
const photoAName = `criminal-profiles/${ids.uploaderA}/face.jpg`;
const photoAUrl = `https://x.supabase.co/storage/v1/object/public/criminal-photos/${photoAName}`;
const photoA2Url = `https://x.supabase.co/storage/v1/object/public/criminal-photos/criminal-profiles/${ids.uploaderA}/face2.jpg`;
const legacyUnknownUrl = `https://x.supabase.co/storage/v1/object/public/criminal-photos/criminal-profiles/d0000000-0000-0000-0000-000000000099/old.jpg`;
const sosTime = "2026-01-01 12:00:00+00";

const seedSql = `
INSERT INTO public.organizations VALUES
  ('${ids.orgA}', 'Watch A', 'nw_group', 'active', NULL),
  ('${ids.orgB}', 'Watch B', 'nw_group', 'active', NULL);
INSERT INTO public.users (id, role, organization_id, active_organization_id, full_name) VALUES
  ('${ids.uploaderA}', 'patroller', '${ids.orgA}', '${ids.orgA}', 'Uploader A'),
  ('${ids.intelA}', 'patroller', '${ids.orgA}', '${ids.orgA}', 'Intel A'),
  ('${ids.intelB}', 'patroller', '${ids.orgB}', '${ids.orgB}', 'Intel B'),
  ('${ids.residentModA}', 'resident', '${ids.orgA}', '${ids.orgA}', 'Mod A'),
  ('${ids.victimA}', 'resident', '${ids.orgA}', '${ids.orgA}', 'Victim A'),
  ('${ids.nwAdminA}', 'nw_admin', '${ids.orgA}', '${ids.orgA}', 'Admin A'),
  ('${ids.nwAdminB}', 'nw_admin', '${ids.orgB}', '${ids.orgB}', 'Admin B');
INSERT INTO public.organization_members (organization_id, user_id, member_role, status) VALUES
  ('${ids.orgA}', '${ids.uploaderA}', 'patroller', 'active'),
  ('${ids.orgA}', '${ids.intelA}', 'patroller', 'active'),
  ('${ids.orgB}', '${ids.intelB}', 'patroller', 'active'),
  ('${ids.orgA}', '${ids.residentModA}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.victimA}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.nwAdminA}', 'nw_admin', 'active'),
  ('${ids.orgB}', '${ids.nwAdminB}', 'nw_admin', 'active');
INSERT INTO public.org_capability_grants (organization_id, user_id, capability)
  VALUES ('${ids.orgA}', '${ids.residentModA}', 'resident_moderator');
INSERT INTO public.criminal_profiles (organization_id, created_by, primary_name, photo_urls)
  VALUES ('${ids.orgA}', '${ids.uploaderA}', 'Suspect A', ARRAY['${photoAUrl}']);
INSERT INTO public.incidents (id, organization_id, submitted_by, reporter_id,
    submitted_by_name, type, description)
  VALUES ('${ids.incidentA}', '${ids.orgA}', '${ids.victimA}', NULL,
    'Victim A', 'theft', 'other household secret incident description');
INSERT INTO public.community_content_reports
    (organization_id, content_type, content_id, reporter_user_id, reason, details)
  VALUES ('${ids.orgA}', 'incident_report', '${ids.incidentA}', '${ids.victimA}', 'other', 'seed report');
INSERT INTO public.sos_alerts (id, resident_id, organization_id, created_at, incident_id)
  VALUES ('${ids.sosAlertA}', '${ids.victimA}', '${ids.orgA}', '${sosTime}', NULL);
INSERT INTO public.chat_messages (id, organization_id, sender_id, text, visibility, is_critical, created_at) VALUES
  ('${ids.chatSosA}', '${ids.orgA}', '${ids.victimA}', 'SOS help me', 'patrol', true, '${sosTime}'),
  ('${ids.chatSosB}', '${ids.orgB}', '${ids.victimA}', 'SOS help me', 'patrol', true, '${sosTime}'),
  ('${ids.chatHelloA}', '${ids.orgA}', '${ids.victimA}', 'hello neighbours', 'patrol', true, '${sosTime}'),
  ('${ids.chatResidentSosA}', '${ids.orgA}', '${ids.victimA}', 'SOS resident channel', 'resident', false, '${sosTime}');
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
await db.exec(stubSql);
await db.exec(seedSql);

// Apply the migration twice: second run proves idempotency.
await db.exec(migrationSql);
await db.exec(migrationSql);
check("migration applies twice (idempotent)", true);

async function asUser(uid, sql, params = []) {
  await db.exec("RESET ROLE");
  await db.query("SELECT set_config('test.uid', $1, false)", [uid ?? ""]);
  await db.exec("SET ROLE authenticated");
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid', '', false)", []);
  }
}
async function expectError(name, uid, sql, params = [], pattern = null) {
  try {
    await asUser(uid, sql, params);
    check(name, false, "call unexpectedly succeeded");
  } catch (e) {
    const msg = e.message.split("\n")[0];
    check(name, !pattern || msg.includes(pattern), msg);
  }
}
const count = async (sql, params = []) =>
  (await db.query(sql, params)).rows[0].n;

// ---- F68 -----------------------------------------------------------------
{
  const before = await asUser(ids.intelA,
    "SELECT public.can_read_criminal_photo($1, $2) AS v", [photoAName, ids.uploaderA]);
  check("F68 watch A intelligence can read A's linked photo", before.rows[0].v === true);
}
// Watch B tries to link A's photo path to its own profile: trigger blocks.
await expectError(
  "F68 watch B cannot link watch A's photo path",
  ids.intelB,
  "INSERT INTO public.criminal_profiles (organization_id, created_by, primary_name, photo_urls) VALUES ($1, $2, 'evil', ARRAY[$3])",
  [ids.orgB, ids.intelB, photoAUrl],
  "does not belong to your neighbourhood watch"
);
// Force a legacy foreign link in as postgres (bypasses trigger). The
// hardened read rule must still deny B (and must not lock A out).
await db.query(
  "INSERT INTO public.criminal_profiles (organization_id, created_by, primary_name, photo_urls) VALUES ($1, $2, 'legacy foreign', ARRAY[$3])",
  [ids.orgB, ids.intelB, photoAUrl]
);
{
  const b = await asUser(ids.intelB,
    "SELECT public.can_read_criminal_photo($1, $2) AS v", [photoAName, ids.uploaderA]);
  check("F68 watch B denied despite foreign profile link", b.rows[0].v === false);
  const a = await asUser(ids.intelA,
    "SELECT public.can_read_criminal_photo($1, $2) AS v", [photoAName, ids.uploaderA]);
  check("F68 watch A still can read its own photo", a.rows[0].v === true);
  await db.query("DELETE FROM public.criminal_profiles WHERE primary_name = 'legacy foreign'");
}
// Legit own-watch link by A (uploader scoped to A) succeeds.
{
  await asUser(ids.intelA,
    "INSERT INTO public.criminal_profiles (organization_id, created_by, primary_name, photo_urls) VALUES ($1, $2, 'Suspect A2', ARRAY[$3])",
    [ids.orgA, ids.intelA, photoA2Url]);
  check("F68 watch A can link its own uploader's new photo", true);
}
// Legacy row with an unknown (deleted) uploader: unrelated update and an
// unchanged photo_urls update must NOT be re-checked / broken.
{
  const r = await db.query(
    "INSERT INTO public.criminal_profiles (organization_id, created_by, primary_name, photo_urls) VALUES ($1, 'gone', 'Legacy', ARRAY[$2]) RETURNING id",
    [ids.orgA, legacyUnknownUrl]
  );
  const legacyId = r.rows[0].id;
  await asUser(ids.intelA,
    "UPDATE public.criminal_profiles SET primary_name = 'Legacy renamed' WHERE id = $1", [legacyId]);
  check("F68 legacy row unrelated update unaffected", true);
  await asUser(ids.intelA,
    "UPDATE public.criminal_profiles SET photo_urls = ARRAY[$2] WHERE id = $1",
    [legacyId, legacyUnknownUrl]);
  check("F68 legacy row unchanged photo_urls update unaffected", true);
  // ...but ADDING a foreign path to that legacy row is still blocked.
  await expectError(
    "F68 adding foreign path to legacy row blocked",
    ids.intelA,
    "UPDATE public.criminal_profiles SET photo_urls = ARRAY[$2, $3] WHERE id = $1",
    [legacyId, photoAUrl.replace(ids.uploaderA, ids.intelB), legacyUnknownUrl]
  );
}

// ---- F38 -----------------------------------------------------------------
{
  await asUser(ids.nwAdminA, "SELECT public.delete_sos_board_alert($1)", [ids.sosAlertA]);
  const alertLeft = await count("SELECT count(*)::int AS n FROM public.sos_alerts WHERE id = $1", [ids.sosAlertA]);
  check("F38 alert in watch A deleted", alertLeft === 0);
  const a = await count("SELECT count(*)::int AS n FROM public.chat_messages WHERE id = $1", [ids.chatSosA]);
  check("F38 SOS chat in watch A deleted", a === 0);
  const b = await count("SELECT count(*)::int AS n FROM public.chat_messages WHERE id = $1", [ids.chatSosB]);
  check("F38 SOS chat in watch B intact", b === 1);
  const h = await count("SELECT count(*)::int AS n FROM public.chat_messages WHERE id = $1", [ids.chatHelloA]);
  check("F38 non-SOS chat in watch A intact", h === 1);
  const r = await count("SELECT count(*)::int AS n FROM public.chat_messages WHERE id = $1", [ids.chatResidentSosA]);
  check("F38 resident-channel SOS-prefixed chat in A intact", r === 1);
}

// ---- F40 -----------------------------------------------------------------
{
  const listed = await asUser(ids.residentModA,
    "SELECT count(*)::int AS n FROM public.list_community_reports('open') WHERE content_type = 'incident_report'");
  check("F40 resident_moderator gets 0 incident_report rows", listed.rows[0].n === 0,
    `got ${listed.rows[0].n}`);
  await expectError(
    "F40 resident_moderator cannot report another household's incident",
    ids.residentModA,
    "SELECT public.report_community_content('incident_report', $1, 'other', NULL)",
    [ids.incidentA]
  );
  const intelListed = await asUser(ids.nwAdminA,
    "SELECT count(*)::int AS n FROM public.list_community_reports('open') WHERE content_type = 'incident_report'");
  check("F40 moderator with intelligence role still lists incident_report rows", intelListed.rows[0].n >= 1,
    `got ${intelListed.rows[0].n}`);
  const rep = await asUser(ids.intelA,
    "SELECT public.report_community_content('incident_report', $1, 'other', NULL) AS id",
    [ids.incidentA]);
  check("F40 intelligence user can report the incident", !!rep.rows[0].id);
}

// ---- F46 -----------------------------------------------------------------
{
  await asUser(ids.nwAdminA, "SELECT public.set_org_neighbour($1, true)", [ids.orgB]);
  const peerEdge = await count(
    "SELECT count(*)::int AS n FROM public.org_neighbours WHERE org_id = $1 AND neighbour_org_id = $2",
    [ids.orgB, ids.orgA]);
  check("F46 A enabling B does NOT insert B->A edge", peerEdge === 0);
  const ownEdge = await count(
    "SELECT count(*)::int AS n FROM public.org_neighbours WHERE org_id = $1 AND neighbour_org_id = $2",
    [ids.orgA, ids.orgB]);
  check("F46 A->B outgoing edge inserted", ownEdge === 1);
  const directA = await asUser(ids.nwAdminA,
    "SELECT public.is_direct_neighbour_org($1) AS v", [ids.orgB]);
  check("F46 B listings not visible to A before B agrees", directA.rows[0].v === false);
  const mineA = await asUser(ids.nwAdminA, "SELECT * FROM public.list_my_org_neighbours()");
  const rowA = mineA.rows.find((x) => x.organization_id === ids.orgB);
  check("F46 list_my_org_neighbours shows pending (neighbour_enabled=false)",
    !!rowA && rowA.neighbour_enabled === false, JSON.stringify(rowA ?? null));

  await asUser(ids.nwAdminB, "SELECT public.set_org_neighbour($1, true)", [ids.orgA]);
  const directA2 = await asUser(ids.nwAdminA,
    "SELECT public.is_direct_neighbour_org($1) AS v", [ids.orgB]);
  check("F46 mutual after B also enables A (A sees B)", directA2.rows[0].v === true);
  const directB2 = await asUser(ids.nwAdminB,
    "SELECT public.is_direct_neighbour_org($1) AS v", [ids.orgA]);
  check("F46 mutual after B also enables A (B sees A)", directB2.rows[0].v === true);

  await asUser(ids.nwAdminA, "SELECT public.set_org_neighbour($1, false)", [ids.orgB]);
  const peerEdgeAfter = await count(
    "SELECT count(*)::int AS n FROM public.org_neighbours WHERE org_id = $1 AND neighbour_org_id = $2",
    [ids.orgB, ids.orgA]);
  check("F46 A disabling removes only A->B edge (B->A kept)", peerEdgeAfter === 1);
  const directA3 = await asUser(ids.nwAdminA,
    "SELECT public.is_direct_neighbour_org($1) AS v", [ids.orgB]);
  check("F46 mutual visibility ends for A after A disables", directA3.rows[0].v === false);
  const directB3 = await asUser(ids.nwAdminB,
    "SELECT public.is_direct_neighbour_org($1) AS v", [ids.orgA]);
  check("F46 mutual visibility ends for B after A disables", directB3.rows[0].v === false);
}

// ---- Grants ----------------------------------------------------------------
{
  const r = await db.query(`
    SELECT has_function_privilege('anon', 'public.can_read_criminal_photo(text,text)', 'EXECUTE') AS anon_ok,
           has_function_privilege('authenticated', 'public.can_read_criminal_photo(text,text)', 'EXECUTE') AS auth_ok,
           has_function_privilege('anon', 'public.set_org_neighbour(uuid,boolean)', 'EXECUTE') AS anon2_ok,
           has_function_privilege('authenticated', 'public.set_org_neighbour(uuid,boolean)', 'EXECUTE') AS auth2_ok
  `);
  check("anon denied, authenticated granted (F68/F46 RPCs)",
    r.rows[0].anon_ok === false && r.rows[0].auth_ok === true
    && r.rows[0].anon2_ok === false && r.rows[0].auth2_ok === true);
}

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

// Suburb-scoped Moderator PGlite tests.
// Builds a minimal stub schema (auth.uid, orgs/suburbs/memberships, capability
// grants, broadcasts, listings, reports, resident profiles + faithful helper
// stubs), seeds PRE-migration rows (a moderator grant with only
// scope_suburb_id set, a row-less moderator, unscoped broadcasts/listings),
// applies 20261213000000_suburb_scoped_moderator.sql TWICE, then checks:
//   * backfill: one suburb row for the scoped grant, none (fail closed) for the other
//   * has_moderator_scope: moderator only in assigned suburb(s); nw_admin/committee org-wide
//   * committee appoints Moderator with suburbs, cannot grant equipment_custodian,
//     multi-suburb grant without suburbs is rejected
//   * post_area_broadcast stores suburb + rejects out-of-scope suburb
//   * set_service_listing_status hides in-scope, 'not found' out-of-scope, no remove for grant mods
//   * moderator_verify_resident verifies in-scope resident, rejects out-of-scope and staff targets
//   * list_community_reports filters to assigned suburbs, reporter ids hidden from moderators
//   * anon has no EXECUTE on the new/migrated RPCs
//
// Run: cd platform/supabase/tests && npm ci && node suburb_scoped_moderator_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(
  path.join(here, "../migrations/20261213000000_suburb_scoped_moderator.sql"), "utf8");

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid
$$;

CREATE TABLE public.users (
  id uuid PRIMARY KEY, role text, platform_role text,
  organization_id uuid, active_organization_id uuid, home_suburb_id uuid,
  full_name text, address text, avatar_url text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.organizations (
  id uuid PRIMARY KEY, name text, type text, status text, primary_suburb_id uuid
);
CREATE TABLE public.suburbs (id uuid PRIMARY KEY, name text, status text NOT NULL DEFAULT 'active', active boolean NOT NULL DEFAULT true);
CREATE TABLE public.organization_suburbs (
  organization_id uuid NOT NULL, suburb_id uuid NOT NULL,
  assignment_type text NOT NULL DEFAULT 'primary', active boolean NOT NULL DEFAULT true,
  assigned_date timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, suburb_id)
);
CREATE TABLE public.organization_members (
  organization_id uuid NOT NULL, user_id uuid NOT NULL,
  member_role text, status text, joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE public.org_capability_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, user_id uuid NOT NULL, capability text NOT NULL,
  title text, scope_suburb_id uuid, note text,
  granted_by uuid, granted_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
  revoked_by uuid, revoked_at timestamptz, revoke_reason text
);
CREATE UNIQUE INDEX org_capability_grants_active_uidx
  ON public.org_capability_grants (organization_id, user_id, capability) WHERE revoked_at IS NULL;
CREATE TABLE public.resident_profiles (
  user_id uuid PRIMARY KEY, home_address text, verification_date timestamptz,
  verification_method text, verification_admin_id uuid, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.resident_verification_vouchers (
  resident_user_id uuid NOT NULL, voucher_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (resident_user_id, voucher_user_id)
);
CREATE TABLE public.area_broadcasts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  author_id uuid, headline text NOT NULL DEFAULT '', body text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
  author_badge text, hidden_at timestamptz, hidden_by uuid, hidden_reason text,
  edited_at timestamptz
);
CREATE TABLE public.local_service_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  owner_user_id uuid, title text, description text, status text NOT NULL DEFAULT 'pending',
  was_published boolean NOT NULL DEFAULT false, moderation_reason text,
  moderated_by uuid, moderated_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  show_to_neighbours boolean NOT NULL DEFAULT false, is_featured boolean NOT NULL DEFAULT false
);
CREATE TABLE public.local_service_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  listing_id uuid, reviewer_user_id uuid, body text, status text NOT NULL DEFAULT 'published',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.city_hub_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author_organization_id uuid,
  title text, content text, status text NOT NULL DEFAULT 'published',
  hidden_at timestamptz, hidden_by uuid, hidden_reason text,
  affected_suburb_ids uuid[] NOT NULL DEFAULT '{}', created_by_user_id uuid
);
CREATE TABLE public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  sender_id uuid, sender_name text, text text, visibility text NOT NULL DEFAULT 'resident',
  suburb_id uuid
);
CREATE TABLE public.incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  submitted_by text, reporter_id text, submitted_by_name text,
  type text, description text, is_anonymous_tip boolean NOT NULL DEFAULT false
);
CREATE TABLE public.criminal_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
  created_by text, primary_name text, status text, risk_level text
);
CREATE TABLE public.community_content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
  content_type text NOT NULL, content_id uuid NOT NULL, reporter_user_id uuid,
  reason text NOT NULL, details text, status text NOT NULL DEFAULT 'open',
  handled_by uuid, handled_at timestamptz, resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.activity_log (action text, detail jsonb, user_id uuid, org_id uuid);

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
CREATE OR REPLACE FUNCTION public.org_access_blocked(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT false $$;
CREATE OR REPLACE FUNCTION public.is_org_nw_admin(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p_org_id IS NOT NULL AND (
    public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (
      SELECT 1 FROM public.users cu
      WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') = 'nw_admin'
        AND (
          (cu.organization_id = p_org_id AND NOT EXISTS (
            SELECT 1 FROM public.organization_members om
            WHERE om.user_id = cu.id AND om.organization_id = p_org_id))
          OR EXISTS (
            SELECT 1 FROM public.organization_members om
            WHERE om.user_id = cu.id AND om.organization_id = p_org_id
              AND om.status = 'active' AND om.member_role = 'nw_admin')
        ))
  );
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
CREATE OR REPLACE FUNCTION public.user_in_org(p_user_id uuid, p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.organization_id = p_org_id)
    OR EXISTS (SELECT 1 FROM public.organization_members om
      WHERE om.user_id = p_user_id AND om.organization_id = p_org_id AND om.status = 'active')
$$;
CREATE OR REPLACE FUNCTION public.is_verified_household(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.resident_profiles rp
    WHERE rp.user_id = p_user_id AND rp.verification_date IS NOT NULL)
$$;
CREATE OR REPLACE FUNCTION public.resident_street_label(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT nullif(trim(coalesce(p_text, '')), '') $$;
CREATE OR REPLACE FUNCTION public.notify_app_user(
  p_user_id uuid, p_kind text, p_title text, p_body text, p_path text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN END; $$;
CREATE OR REPLACE FUNCTION public.write_staff_activity(
  p_action text, p_detail jsonb, p_user_id uuid DEFAULT NULL, p_org_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN INSERT INTO public.activity_log VALUES (p_action, p_detail, p_user_id, p_org_id); END; $$;
CREATE OR REPLACE FUNCTION public.can_moderate_incidents() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN (
          'admin','technical_support','nw_admin','committee'))
$$;
CREATE OR REPLACE FUNCTION public.can_view_criminal_intelligence() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff()
      OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
          AND replace(lower(trim(u.role::text)), '-', '_') IN (
            'volunteer','patroller','investigator','committee','nw_admin',
            'admin','technical_support','security_admin'))
$$;
CREATE OR REPLACE FUNCTION public.is_chat_ops_member() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.can_moderate_incidents()
      OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN (
          'patroller','volunteer','investigator','security_admin'))
$$;
CREATE OR REPLACE FUNCTION public.is_area_broadcast_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.organization_members om
      WHERE om.user_id = auth.uid() AND om.status = 'active'
        AND om.member_role IN ('nw_admin', 'committee')
        AND om.organization_id = public.working_organization_id())
$$;
CREATE OR REPLACE FUNCTION public.has_org_capability(p_capability text, p_org_id uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.org_capability_grants g
    WHERE g.user_id = auth.uid()
      AND g.organization_id = coalesce(p_org_id, public.working_organization_id())
      AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
      AND (g.capability = p_capability
        OR (p_capability = 'resident_broadcaster' AND g.capability = 'resident_moderator')))
$$;
CREATE OR REPLACE FUNCTION public.can_post_area_broadcast() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN (
          'admin','technical_support','nw_admin','committee'))
    OR public.has_org_capability('resident_broadcaster')
$$;
CREATE OR REPLACE FUNCTION public.is_watch_local_staff_role(p_role text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(p_role, '') IN ('admin','technical_support','nw_admin','committee')
$$;
CREATE OR REPLACE FUNCTION public.is_resident_staff_verifier() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
        AND replace(lower(trim(cu.role::text)), '-', '_') IN (
          'admin','technical_support','nw_admin','patroller','committee'))
$$;
CREATE OR REPLACE FUNCTION public.resident_in_caller_scope(p_resident_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users ru WHERE ru.id = p_resident_user_id
        AND (ru.organization_id IN (SELECT public.current_org_ids())
          OR EXISTS (SELECT 1 FROM public.organization_members om
            WHERE om.user_id = ru.id AND om.status = 'active'
              AND om.organization_id IN (SELECT public.current_org_ids()))))
$$;
CREATE OR REPLACE FUNCTION public.mark_resident_verified(p_resident_user_id uuid, p_method text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.resident_profiles (user_id, verification_date, verification_admin_id, verification_method, updated_at)
  VALUES (p_resident_user_id, now(), CASE WHEN p_method = 'staff' THEN auth.uid() ELSE NULL END, p_method, now())
  ON CONFLICT (user_id) DO UPDATE SET
    verification_date = COALESCE(public.resident_profiles.verification_date, EXCLUDED.verification_date),
    verification_method = COALESCE(public.resident_profiles.verification_method, EXCLUDED.verification_method),
    updated_at = now()
  WHERE public.resident_profiles.verification_date IS NULL;
END; $$;
CREATE OR REPLACE FUNCTION public.hide_service_review(p_id uuid, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN END; $$;
CREATE OR REPLACE FUNCTION public.is_direct_neighbour_org(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT false $$;
-- Pre-migration shapes replaced by the migration (return types/signatures change).
CREATE OR REPLACE FUNCTION public.can_manage_org_capabilities(p_org_id uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR public.is_org_nw_admin(coalesce(p_org_id, public.working_organization_id()))
$$;
CREATE OR REPLACE FUNCTION public.can_moderate_resident_content(p_org_id uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.can_moderate_incidents()
    OR public.has_org_capability('resident_moderator', coalesce(p_org_id, public.working_organization_id()))
$$;
CREATE OR REPLACE FUNCTION public.post_area_broadcast(p_headline text, p_body text)
RETURNS public.area_broadcasts LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN RAISE EXCEPTION 'stub'; END; $$;
CREATE OR REPLACE FUNCTION public.list_area_broadcasts(p_limit integer DEFAULT 8)
RETURNS TABLE (id uuid, headline text, body text, created_at timestamptz, expires_at timestamptz,
  author_name text, pinned_until timestamptz, activity_until timestamptz, edited_at timestamptz,
  author_id uuid, author_badge text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::timestamptz,
    NULL::text, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::uuid, NULL::text WHERE false $$;
CREATE OR REPLACE FUNCTION public.list_org_capability_grants(p_include_revoked boolean DEFAULT false)
RETURNS TABLE (id uuid, user_id uuid, full_name text, street_label text, capability text, title text,
  granted_by_name text, granted_at timestamptz, expires_at timestamptz,
  revoked_at timestamptz, revoked_by_name text, revoke_reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text,
    NULL::text, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::text WHERE false $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC;
`;

const ids = {
  orgA: "11111111-1111-1111-1111-111111111111",
  s1: "11111111-0000-0000-0000-000000000001",
  s2: "11111111-0000-0000-0000-000000000002",
  s3: "11111111-0000-0000-0000-000000000003",
  nwAdmin: "a0000000-0000-0000-0000-000000000001",
  committee: "a0000000-0000-0000-0000-000000000002",
  fakeCommittee: "a0000000-0000-0000-0000-000000000003",
  mod: "a0000000-0000-0000-0000-000000000004",
  modNoSuburb: "a0000000-0000-0000-0000-000000000005",
  verifiedB: "a0000000-0000-0000-0000-000000000006",
  verifiedC: "a0000000-0000-0000-0000-000000000007",
  pendingS1: "a0000000-0000-0000-0000-000000000008",
  pendingS2: "a0000000-0000-0000-0000-000000000009",
  pendingS1b: "a0000000-0000-0000-0000-00000000000a",
  owner: "a0000000-0000-0000-0000-00000000000b",
  patroller: "a0000000-0000-0000-0000-00000000000c",
  reporter: "a0000000-0000-0000-0000-00000000000d",
  orgB: "22222222-2222-2222-2222-222222222222",
  s4: "22222222-0000-0000-0000-000000000004",
  s5: "22222222-0000-0000-0000-000000000005",
  orphanMod: "b0000000-0000-0000-0000-000000000001",
  broadcast1: "c0000000-0000-0000-0000-000000000001",
  listing1: "c0000000-0000-0000-0000-000000000002",
  listing2: "c0000000-0000-0000-0000-000000000003",
};

const seedSql = `
INSERT INTO public.suburbs (id, name) VALUES
  ('${ids.s1}', 'Theescombe'), ('${ids.s2}', 'Fernglen'), ('${ids.s3}', 'Otherplace');
INSERT INTO public.organizations (id, name, type, status, primary_suburb_id) VALUES
  ('${ids.orgA}', 'Watch A', 'nw_group', 'active', '${ids.s1}'),
  ('${ids.orgB}', 'Watch B', 'nw_group', 'active', NULL);
INSERT INTO public.suburbs (id, name) VALUES ('${ids.s4}', 'Burb Four'), ('${ids.s5}', 'Burb Five');
INSERT INTO public.organization_suburbs (organization_id, suburb_id, assignment_type) VALUES
  ('${ids.orgB}', '${ids.s4}', 'primary'), ('${ids.orgB}', '${ids.s5}', 'secondary');
INSERT INTO public.users (id, role, organization_id, active_organization_id, home_suburb_id, full_name) VALUES
  ('${ids.orphanMod}', 'resident', '${ids.orgB}', '${ids.orgB}', NULL, 'Orphan Mod');
INSERT INTO public.organization_members (organization_id, user_id, member_role, status) VALUES
  ('${ids.orgB}', '${ids.orphanMod}', 'resident', 'active');
INSERT INTO public.resident_profiles (user_id, verification_date, verification_method) VALUES
  ('${ids.orphanMod}', now(), 'staff');
INSERT INTO public.org_capability_grants (organization_id, user_id, capability, scope_suburb_id)
  VALUES ('${ids.orgB}', '${ids.orphanMod}', 'resident_moderator', NULL);
INSERT INTO public.organization_suburbs (organization_id, suburb_id, assignment_type) VALUES
  ('${ids.orgA}', '${ids.s1}', 'primary'), ('${ids.orgA}', '${ids.s2}', 'secondary');
INSERT INTO public.users (id, role, organization_id, active_organization_id, home_suburb_id, full_name) VALUES
  ('${ids.nwAdmin}', 'nw_admin', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Admin A'),
  ('${ids.committee}', 'committee', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Committee A'),
  ('${ids.fakeCommittee}', 'committee', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Fake Committee'),
  ('${ids.mod}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Mod A'),
  ('${ids.modNoSuburb}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s3}', 'Mod NoSuburb'),
  ('${ids.verifiedB}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s2}', 'Verified B'),
  ('${ids.verifiedC}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Verified C'),
  ('${ids.pendingS1}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Pending S1'),
  ('${ids.pendingS2}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s2}', 'Pending S2'),
  ('${ids.pendingS1b}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Pending S1b'),
  ('${ids.owner}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Owner'),
  ('${ids.patroller}', 'patroller', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Patroller A'),
  ('${ids.reporter}', 'resident', '${ids.orgA}', '${ids.orgA}', '${ids.s1}', 'Reporter');
INSERT INTO public.organization_members (organization_id, user_id, member_role, status) VALUES
  ('${ids.orgA}', '${ids.nwAdmin}', 'nw_admin', 'active'),
  ('${ids.orgA}', '${ids.committee}', 'committee', 'active'),
  ('${ids.orgA}', '${ids.mod}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.modNoSuburb}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.verifiedB}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.verifiedC}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.patroller}', 'patroller', 'active');
INSERT INTO public.resident_profiles (user_id, verification_date, verification_method) VALUES
  ('${ids.mod}', now(), 'staff'), ('${ids.modNoSuburb}', now(), 'staff'),
  ('${ids.verifiedB}', now(), 'staff'), ('${ids.verifiedC}', now(), 'staff'),
  ('${ids.pendingS1}', NULL, NULL), ('${ids.pendingS2}', NULL, NULL), ('${ids.pendingS1b}', NULL, NULL);
-- Pre-migration grants: scoped only via legacy scope_suburb_id (mod), and row-less (modNoSuburb).
INSERT INTO public.org_capability_grants (organization_id, user_id, capability, scope_suburb_id)
  VALUES ('${ids.orgA}', '${ids.mod}', 'resident_moderator', '${ids.s1}'),
         ('${ids.orgA}', '${ids.modNoSuburb}', 'resident_moderator', NULL);
INSERT INTO public.area_broadcasts (id, organization_id, author_id, headline, body, author_badge)
  VALUES ('${ids.broadcast1}', '${ids.orgA}', '${ids.mod}', 'Old notice', 'Old body', 'moderator');
INSERT INTO public.local_service_listings (id, organization_id, owner_user_id, title, description, status, was_published)
  VALUES ('${ids.listing1}', '${ids.orgA}', '${ids.owner}', 'Plumber', 'Fixes pipes well', 'published', true),
         ('${ids.listing2}', '${ids.orgA}', '${ids.owner}', 'Electrician', 'Wires houses safely', 'published', true);
INSERT INTO public.community_content_reports (organization_id, content_type, content_id, reporter_user_id, reason)
  VALUES ('${ids.orgA}', 'service_listing', '${ids.listing1}', '${ids.reporter}', 'spam'),
         ('${ids.orgA}', 'service_listing', '${ids.listing2}', '${ids.reporter}', 'scam');
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
try { await db.exec(stubSql); } catch (e) { console.error('STUB FAIL', e.message, 'pos=', e.position, 'where=', e.where); throw e; }
try { await db.exec(seedSql); } catch (e) { console.error('SEED FAIL', e.message, 'pos=', e.position); throw e; }
try { await db.exec(migrationSql); } catch (e) { console.error('MIG1 FAIL', e.message, 'pos=', e.position); throw e; }
try { await db.exec(migrationSql); } catch (e) { console.error('MIG2 FAIL', e.message, 'pos=', e.position); throw e; }
check("migration applies twice (idempotent)", true);

// Listing2 belongs to S2 (set after migration adds the column).
await db.query("UPDATE public.local_service_listings SET suburb_id = $1 WHERE id = $2", [ids.s2, ids.listing2]);

async function asUser(uid, sql, params = []) {
  await db.exec("RESET ROLE");
  await db.query("SELECT set_config('test.uid', $1, false)", [uid ?? ""]);
  await db.exec("SET ROLE authenticated");
  try { return await db.query(sql, params); }
  finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid', '', false)", []);
  }
}
async function expectError(name, uid, sql, params = [], pattern = null) {
  try { await asUser(uid, sql, params); check(name, false, "call unexpectedly succeeded"); }
  catch (e) {
    const msg = e.message.split("\n")[0];
    check(name, !pattern || msg.includes(pattern), msg);
  }
}
const scalar = async (uid, sql, params = []) => (await asUser(uid, sql, params)).rows[0];
const rootScalar = async (sql, params = []) => (await db.query(sql, params)).rows[0];

// --- Backfill / columns -------------------------------------------------------
check("suburb_id columns exist on broadcasts/listings/profiles",
  Number((await rootScalar(`SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema='public' AND column_name='suburb_id'
      AND table_name IN ('area_broadcasts','local_service_listings','resident_profiles')`)).n) === 3);
check("legacy scope_suburb_id backfilled into grant suburbs",
  Number((await rootScalar(`SELECT count(*)::int AS n FROM public.org_capability_grant_suburbs gs
    JOIN public.org_capability_grants g ON g.id = gs.grant_id
    WHERE g.user_id = $1 AND gs.suburb_id = $2`, [ids.mod, ids.s1])).n) === 1);
check("moderator with foreign home suburb backfills to org primary",
  Number((await rootScalar(`SELECT count(*)::int AS n FROM public.org_capability_grant_suburbs gs
    JOIN public.org_capability_grants g ON g.id = gs.grant_id
    WHERE g.user_id = $1 AND gs.suburb_id = $2`, [ids.modNoSuburb, ids.s1])).n) === 1);
check("unresolvable moderator stays row-less (fail closed)",
  Number((await rootScalar(`SELECT count(*)::int AS n FROM public.org_capability_grant_suburbs gs
    JOIN public.org_capability_grants g ON g.id = gs.grant_id WHERE g.user_id = $1`, [ids.orphanMod])).n) === 0);
check("broadcast backfilled to org primary suburb",
  (await rootScalar("SELECT suburb_id::text AS s FROM public.area_broadcasts WHERE id = $1", [ids.broadcast1])).s === ids.s1);
check("resident profile backfilled from home suburb",
  (await rootScalar("SELECT suburb_id::text AS s FROM public.resident_profiles WHERE user_id = $1", [ids.pendingS2])).s === ids.s2);

// --- has_moderator_scope -------------------------------------------------------
check("moderator in assigned suburb", (await scalar(ids.mod,
  "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgA, ids.s1])).v === true);
check("moderator NOT in other suburb", (await scalar(ids.mod,
  "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgA, ids.s2])).v === false);
check("moderator NOT with null suburb", (await scalar(ids.mod,
  "SELECT public.has_moderator_scope($1, NULL) AS v", [ids.orgA])).v === false);
check("row-less moderator scopes nowhere", (await scalar(ids.orphanMod,
  "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgB, ids.s4])).v === false);
check("nw_admin org-wide", (await scalar(ids.nwAdmin,
  "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgA, ids.s2])).v === true);
check("active committee org-wide", (await scalar(ids.committee,
  "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgA, ids.s2])).v === true);

// --- Appointment ----------------------------------------------------------------
{
  const r = await asUser(ids.committee,
    "SELECT (public.grant_org_capability($1, 'resident_moderator', NULL, NULL, NULL, ARRAY[$2]::uuid[])).id AS id",
    [ids.verifiedB, ids.s2]);
  check("committee appoints moderator with suburb", Boolean(r.rows[0].id));
  check("committee-granted suburb persisted",
    (await scalar(ids.verifiedB, "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgA, ids.s2])).v === true);
  check("committee-granted moderator not scoped to S1",
    (await scalar(ids.verifiedB, "SELECT public.has_moderator_scope($1, $2) AS v", [ids.orgA, ids.s1])).v === false);
  const act = await rootScalar("SELECT detail FROM public.activity_log WHERE action='capability_granted' ORDER BY detail->>'target_user_id' LIMIT 1");
  check("audit captures committee appointer", String(JSON.stringify(act.detail)).includes('"committee"'));
}
await expectError("committee cannot grant equipment_custodian", ids.committee,
  "SELECT public.grant_org_capability($1, 'equipment_custodian')", [ids.patroller], "forbidden");
await expectError("users.role-only committee cannot appoint (strict membership)", ids.fakeCommittee,
  "SELECT public.grant_org_capability($1, 'resident_moderator', NULL, NULL, NULL, ARRAY[$2]::uuid[])",
  [ids.verifiedC, ids.s1], "forbidden");
await expectError("multi-suburb org requires suburb selection", ids.nwAdmin,
  "SELECT public.grant_org_capability($1, 'resident_moderator')", [ids.verifiedC], "choose at least one suburb");
await expectError("invalid suburb rejected", ids.nwAdmin,
  "SELECT public.grant_org_capability($1, 'resident_moderator', NULL, NULL, NULL, ARRAY[$2]::uuid[])",
  [ids.verifiedC, ids.s3], "invalid suburb");

// --- Broadcasts -------------------------------------------------------------------
await expectError("moderator cannot post to unassigned suburb", ids.mod,
  "SELECT public.post_area_broadcast('Hi', 'Body text here', $1)", [ids.s2], "outside your assigned suburb");
{
  const r = await asUser(ids.mod, "SELECT (public.post_area_broadcast('Water', 'Shutdown Thursday'))::text AS v", []);
  check("moderator broadcast defaults to sole suburb", r.rows[0].v.includes(ids.s1));
}
await expectError("row-less moderator cannot broadcast", ids.orphanMod,
  "SELECT public.post_area_broadcast('Hi', 'Body text here')", [], "choose your suburb");

// --- Service listings ---------------------------------------------------------------
await asUser(ids.mod, "SELECT public.set_service_listing_status($1, 'hidden', 'spammy')", [ids.listing1]);
check("moderator hides in-scope listing",
  (await rootScalar("SELECT status FROM public.local_service_listings WHERE id = $1", [ids.listing1])).status === "hidden");
await expectError("moderator cannot touch out-of-scope listing", ids.mod,
  "SELECT public.set_service_listing_status($1, 'hidden', 'spammy')", [ids.listing2], "not found");
await expectError("grant moderator cannot remove listings (soft-hide only)", ids.mod,
  "SELECT public.set_service_listing_status($1, 'removed')", [ids.listing1], "you cannot change this listing");
await asUser(ids.mod, "SELECT public.set_service_listing_status($1, 'published')", [ids.listing1]);
check("moderator restores hidden listing",
  (await rootScalar("SELECT status FROM public.local_service_listings WHERE id = $1", [ids.listing1])).status === "published");

// --- Resident verification ------------------------------------------------------------
{
  const r = await asUser(ids.mod, "SELECT (public.moderator_verify_resident($1, 'verify'))->>'method' AS m", [ids.pendingS1]);
  check("moderator verifies in-scope resident", r.rows[0].m === "moderator");
  check("verified flag persisted",
    (await rootScalar("SELECT verification_date IS NOT NULL AS v FROM public.resident_profiles WHERE user_id = $1", [ids.pendingS1])).v === true);
}
await expectError("moderator cannot verify out-of-scope resident", ids.mod,
  "SELECT public.moderator_verify_resident($1, 'verify')", [ids.pendingS2], "outside your assigned suburb");
await expectError("moderator cannot verify staff accounts", ids.mod,
  "SELECT public.moderator_verify_resident($1, 'verify')", [ids.nwAdmin], "only household resident accounts");
await expectError("row-less moderator cannot verify anyone", ids.orphanMod,
  "SELECT public.moderator_verify_resident($1, 'verify')", [ids.pendingS1b], "outside your assigned suburb");
{
  const pending = await asUser(ids.mod, "SELECT user_id::text AS u FROM public.list_pending_residents_for_moderator()");
  const seen = pending.rows.map((r) => r.u);
  check("moderator pending list is suburb-filtered",
    seen.includes(ids.pendingS2) === false && seen.includes(ids.pendingS1b) === true,
    JSON.stringify(seen));
}

// --- Community reports queue ------------------------------------------------------------
{
  const r = await asUser(ids.mod, "SELECT content_id::text AS c, reporter_ids FROM public.list_community_reports('open')");
  const seen = r.rows.map((x) => x.c);
  check("queue includes in-scope listing report", seen.includes(ids.listing1), JSON.stringify(seen));
  check("queue excludes out-of-scope listing report", !seen.includes(ids.listing2));
  check("reporter identity hidden from moderator",
    r.rows.every((x) => x.reporter_ids === null));
}

// --- Privileges ---------------------------------------------------------------------------
for (const sig of ["has_moderator_scope(uuid, uuid)", "moderator_verify_resident(uuid, text)", "grant_org_capability(uuid, text, text, text, timestamptz, uuid[])"]) {
  const res = await rootScalar(
    "SELECT has_function_privilege('anon', $1::regprocedure::oid, 'EXECUTE') AS a, has_function_privilege('authenticated', $1::regprocedure::oid, 'EXECUTE') AS u",
    [`public.${sig}`]);
  check(`anon denied / authenticated allowed: ${sig}`, res.a === false && res.u === true);
}

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

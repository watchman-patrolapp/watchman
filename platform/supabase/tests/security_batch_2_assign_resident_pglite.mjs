// Security Batch 2 (F18) PGlite isolation tests for
// assign_resident_to_neighborhood. NOT a migration: it builds a minimal
// stub schema (auth.uid, users/organizations/organization_members/
// resident_profiles, and faithful copies of the helper functions the
// migration calls), applies
// platform/supabase/migrations/20261212020000_security_batch_2_assign_resident.sql
// TWICE (idempotency), then impersonates users and checks:
//   1. a patroller of watch A cannot assign anyone (any more);
//   2. watch A's nw_admin/committee cannot grab an active user of watch B;
//   3. platform/global staff moving watch B's nw_admin into watch A succeeds
//      but lands as 'resident' membership and does NOT strip B's nw_admin
//      membership;
//   4. watch A's nw_admin moving an in-scope resident succeeds;
//   5. the pending-join-request path approves an unassigned requester;
//   6. anon/PUBLIC cannot execute the function.
//
// Run:
//   cd platform/supabase/tests
//   npm install --no-save @electric-sql/pglite
//   node security_batch_2_assign_resident_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationPath = path.join(
  here,
  "../migrations/20261212020000_security_batch_2_assign_resident.sql"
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

CREATE TABLE public.users (
  id uuid PRIMARY KEY, role text, platform_role text,
  organization_id uuid, active_organization_id uuid, home_suburb_id uuid
);
CREATE TABLE public.organizations (
  id uuid PRIMARY KEY, name text, type text, status text, primary_suburb_id uuid
);
CREATE TABLE public.organization_members (
  organization_id uuid NOT NULL, user_id uuid NOT NULL,
  member_role text, status text, joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE public.resident_profiles (
  user_id uuid PRIMARY KEY, updated_at timestamptz NOT NULL DEFAULT now()
);

-- Faithful stubs of the helpers the migration calls.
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
CREATE OR REPLACE FUNCTION public.is_org_nw_admin(p_org_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p_org_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.users cu WHERE cu.id = auth.uid()
      AND replace(lower(trim(cu.role::text)), '-', '_') = 'nw_admin'
      AND (cu.organization_id = p_org_id OR EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.user_id = cu.id AND om.organization_id = p_org_id
          AND om.status = 'active' AND om.member_role = 'nw_admin')))
$$;
CREATE OR REPLACE FUNCTION public.can_review_organization_requests() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL AND (public.is_platform_staff() OR public.is_global_app_staff())
$$;
CREATE OR REPLACE FUNCTION public.resident_in_caller_scope(p_resident_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff() OR EXISTS (
    SELECT 1 FROM public.users ru WHERE ru.id = p_resident_user_id AND (
      ru.organization_id IN (SELECT public.current_org_ids())
      OR EXISTS (SELECT 1 FROM public.organization_members om
        WHERE om.user_id = ru.id AND om.status = 'active'
          AND om.organization_id IN (SELECT public.current_org_ids()))))
$$;

-- Minimal stand-in for the pre-Batch-2 body; the migration must replace it.
CREATE OR REPLACE FUNCTION public.assign_resident_to_neighborhood(
  p_resident_user_id uuid, p_organization_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN RETURN jsonb_build_object('ok', true); END;
$$;
REVOKE ALL ON FUNCTION public.assign_resident_to_neighborhood(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.assign_resident_to_neighborhood(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
`;

const ids = {
  orgA: "11111111-1111-1111-1111-111111111111",
  orgB: "22222222-2222-2222-2222-222222222222",
  globalAdmin: "a0000000-0000-0000-0000-000000000001",
  patrollerA: "a0000000-0000-0000-0000-000000000002",
  nwAdminA: "a0000000-0000-0000-0000-000000000003",
  committeeA: "a0000000-0000-0000-0000-000000000004",
  victimB: "b0000000-0000-0000-0000-000000000001", // nw_admin of watch B
  residentA: "a0000000-0000-0000-0000-000000000005",
  pendingUser: "a0000000-0000-0000-0000-000000000006", // pending join to A
};

const seedSql = `
INSERT INTO public.organizations VALUES
  ('${ids.orgA}', 'Watch A', 'nw_group', 'active', NULL),
  ('${ids.orgB}', 'Watch B', 'nw_group', 'active', NULL);
INSERT INTO public.users (id, role, organization_id, active_organization_id) VALUES
  ('${ids.globalAdmin}', 'admin', NULL, NULL),
  ('${ids.patrollerA}', 'patroller', '${ids.orgA}', '${ids.orgA}'),
  ('${ids.nwAdminA}', 'nw_admin', '${ids.orgA}', '${ids.orgA}'),
  ('${ids.committeeA}', 'committee', '${ids.orgA}', '${ids.orgA}'),
  ('${ids.victimB}', 'nw_admin', '${ids.orgB}', '${ids.orgB}'),
  ('${ids.residentA}', 'resident', '${ids.orgA}', '${ids.orgA}'),
  ('${ids.pendingUser}', 'resident', NULL, NULL);
INSERT INTO public.organization_members (organization_id, user_id, member_role, status) VALUES
  ('${ids.orgA}', '${ids.patrollerA}', 'patroller', 'active'),
  ('${ids.orgA}', '${ids.nwAdminA}', 'nw_admin', 'active'),
  ('${ids.orgA}', '${ids.committeeA}', 'committee', 'active'),
  ('${ids.orgB}', '${ids.victimB}', 'nw_admin', 'active'),
  ('${ids.orgA}', '${ids.residentA}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.pendingUser}', 'resident', 'pending');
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

async function expectError(name, uid, target, dest) {
  try {
    await asUser(
      uid,
      "SELECT public.assign_resident_to_neighborhood($1, $2)",
      [target, dest]
    );
    check(name, false, "call unexpectedly succeeded");
  } catch (e) {
    check(name, true, e.message.split("\n")[0]);
  }
}

async function memberRow(org, user) {
  const r = await db.query(
    "SELECT member_role, status FROM public.organization_members WHERE organization_id = $1 AND user_id = $2",
    [org, user]
  );
  return r.rows[0] ?? null;
}

// 1. Patroller of watch A is rejected (even for an in-scope resident of A).
await expectError(
  "patroller of watch A rejected",
  ids.patrollerA, ids.residentA, ids.orgA
);
// 1b. Patroller of watch A cannot grab watch B's admin either.
await expectError(
  "patroller of watch A cannot grab watch B admin",
  ids.patrollerA, ids.victimB, ids.orgA
);
// 2. Watch A's nw_admin and committee cannot grab an active user of watch B.
await expectError(
  "nw_admin of watch A cannot grab watch B user",
  ids.nwAdminA, ids.victimB, ids.orgA
);
await expectError(
  "committee of watch A cannot grab watch B user",
  ids.committeeA, ids.victimB, ids.orgA
);
{
  const b = await memberRow(ids.orgB, ids.victimB);
  check(
    "watch B admin membership untouched after rejected grabs",
    b?.member_role === "nw_admin" && b?.status === "active"
  );
  const a = await memberRow(ids.orgA, ids.victimB);
  check("no watch A membership created for watch B admin", a === null);
}

// 3. Authorized (global) move of watch B's nw_admin into watch A succeeds,
//    lands as 'resident' (never nw_admin from users.role), and preserves
//    watch B's nw_admin membership.
{
  const r = await asUser(
    ids.globalAdmin,
    "SELECT public.assign_resident_to_neighborhood($1, $2) AS out",
    [ids.victimB, ids.orgA]
  );
  const out = r.rows[0].out;
  check("global staff move succeeds", out?.ok === true);
  check("moved user is NOT granted nw_admin in destination",
    out?.member_role === "resident", JSON.stringify(out));
  const a = await memberRow(ids.orgA, ids.victimB);
  const b = await memberRow(ids.orgB, ids.victimB);
  check("destination membership is resident/active",
    a?.member_role === "resident" && a?.status === "active");
  check("watch B nw_admin membership NOT stripped",
    b?.member_role === "nw_admin" && b?.status === "active");
}

// 4. Watch A's nw_admin moving an in-scope resident succeeds.
{
  const r = await asUser(
    ids.nwAdminA,
    "SELECT public.assign_resident_to_neighborhood($1, $2) AS out",
    [ids.residentA, ids.orgA]
  );
  check("nw_admin of watch A moves in-scope resident",
    r.rows[0].out?.member_role === "resident");
}

// 5. Pending join request: watch A's nw_admin can assign the requester.
{
  const r = await asUser(
    ids.nwAdminA,
    "SELECT public.assign_resident_to_neighborhood($1, $2) AS out",
    [ids.pendingUser, ids.orgA]
  );
  const row = await memberRow(ids.orgA, ids.pendingUser);
  check("pending joiner assigned active via nw_admin",
    r.rows[0].out?.ok === true && row?.status === "active" &&
    row?.member_role === "resident");
}

// 6. Grants: anon cannot execute; authenticated can (checked post-migration).
{
  const r = await db.query(`
    SELECT has_function_privilege('anon', 'public.assign_resident_to_neighborhood(uuid,uuid)', 'EXECUTE') AS anon_ok,
           has_function_privilege('authenticated', 'public.assign_resident_to_neighborhood(uuid,uuid)', 'EXECUTE') AS auth_ok
  `);
  check("anon denied, authenticated granted",
    r.rows[0].anon_ok === false && r.rows[0].auth_ok === true);
}

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

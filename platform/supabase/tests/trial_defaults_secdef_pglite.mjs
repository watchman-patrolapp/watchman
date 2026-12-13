// 20261213210000_trial_defaults_secdef_and_tier_validation PGlite tests:
//  1. organizations_trial_defaults() (SECURITY DEFINER) picks up the catalog
//     trial_months for a NON-STAFF org insert, even though
//     platform_billing_catalog SELECT is staff-only via RLS (the old
//     SECURITY INVOKER trigger saw no row and fell back to 6 months).
//  2. admin_manage_org_billing record_payment rejects an invalid tier with a
//     clear 'invalid tier' error (22023) instead of a raw CHECK violation,
//     and a valid tier still records payment.
// Run: cd platform/supabase/tests && npm ci && node trial_defaults_secdef_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const baseMigration = readFileSync(
  path.join(here, "../migrations/20261213200000_trial_and_subscription_modes.sql"), "utf8");
const newMigration = readFileSync(
  path.join(here, "../migrations/20261213210000_trial_defaults_secdef_and_tier_validation.sql"), "utf8");

const ids = {
  resident: "e0000000-0000-4000-8000-000000000001",
  globalAdmin: "e0000000-0000-4000-8000-000000000002",
  freshOrg: "e0000000-0000-4000-8000-000000000099",
};

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
CREATE TABLE public.users (id uuid PRIMARY KEY, role text, platform_role text, organization_id uuid);
CREATE OR REPLACE FUNCTION public.is_global_app_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
    AND lower(trim(u.role::text)) IN ('admin','technical_support')) $$;
CREATE OR REPLACE FUNCTION public.is_platform_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
    AND u.platform_role IN ('platform_owner','platform_ops','platform_support')) $$;
CREATE TABLE public.organizations (
  id uuid PRIMARY KEY, name text NOT NULL UNIQUE, type text NOT NULL DEFAULT 'nw_group',
  status text NOT NULL DEFAULT 'active', subscription_tier text NOT NULL DEFAULT 'standard',
  subscription_expires_at timestamptz, annual_fee_status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(), annual_fee_zar integer);
CREATE TABLE public.organization_members (
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  member_role text NOT NULL, status text NOT NULL DEFAULT 'active',
  PRIMARY KEY (organization_id, user_id));
CREATE TABLE public.platform_billing_catalog (
  id text PRIMARY KEY, trial_months integer NOT NULL DEFAULT 2,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by_user_id uuid);
CREATE TABLE public.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  tier text NOT NULL CHECK (tier IN ('beta', 'standard', 'premium')),
  amount_zar integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
  payment_status text NOT NULL DEFAULT 'pending', payment_method text,
  invoice_url text, notes text, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
GRANT USAGE ON SCHEMA public, auth TO authenticated, service_role, anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
INSERT INTO auth.users (id) VALUES ('${ids.resident}'), ('${ids.globalAdmin}');
INSERT INTO public.users (id, role, platform_role) VALUES
  ('${ids.resident}','resident','none'),
  ('${ids.globalAdmin}','admin','none');
INSERT INTO public.platform_billing_catalog (id, trial_months) VALUES ('default', 2);
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
await db.exec(stubSql);
await db.exec(baseMigration);
await db.exec(newMigration);
await db.exec(newMigration); // idempotent re-run
check("new migration applies twice (idempotent)", true);

// Catalog says 9 trial months; SELECT is staff-only via RLS (as in prod).
await db.query("UPDATE public.platform_billing_catalog SET trial_months = 9 WHERE id = 'default'");
await db.exec(`
  ALTER TABLE public.platform_billing_catalog ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS platform_billing_catalog_staff_select ON public.platform_billing_catalog;
  CREATE POLICY platform_billing_catalog_staff_select
    ON public.platform_billing_catalog FOR SELECT TO authenticated
    USING (public.is_platform_staff() OR public.is_global_app_staff());
`);

async function asRole(uid, role, sql, params = []) {
  await db.exec("RESET ROLE");
  await db.query("SELECT set_config('test.uid', $1, false)", [uid ?? ""]);
  await db.exec(`SET ROLE ${role}`);
  try { return await db.query(sql, params); }
  finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid', '', false)", []);
  }
}

// Sanity: the non-staff caller really cannot see the catalog row (the bug).
const seen = await asRole(ids.resident, "authenticated",
  "SELECT count(*)::int AS n FROM public.platform_billing_catalog");
check("non-staff sees no catalog rows (RLS staff-only)", seen.rows[0].n === 0);

// Non-staff org insert: trigger must still apply the catalog's 9 months.
await asRole(ids.resident, "authenticated",
  "INSERT INTO public.organizations (id, name) VALUES ($1, 'Fresh NHW SecDef')", [ids.freshOrg]);
const org = await db.query(
  `SELECT trial_started_at IS NOT NULL AS s,
          trial_ends_at = trial_started_at + interval '9 months' AS nine,
          trial_ends_at = trial_started_at + interval '6 months' AS six
     FROM public.organizations WHERE id = $1`, [ids.freshOrg]);
check("non-staff insert gets trial window", org.rows[0].s === true);
check("non-staff insert picks up catalog trial_months=9 (not 6 fallback)",
  org.rows[0].nine === true && org.rows[0].six === false,
  JSON.stringify(org.rows[0]));

// Invalid tier: clear 22023 'invalid tier' error, no raw CHECK violation.
let tierErr = null;
try {
  await asRole(ids.globalAdmin, "authenticated",
    "SELECT public.admin_manage_org_billing($1,'record_payment',$2::jsonb)",
    [ids.freshOrg, JSON.stringify({ amount_zar: 100, payment_method: "eft", tier: "gold" })]);
} catch (err) {
  tierErr = err;
}
const tierMsg = tierErr ? String(tierErr.message || tierErr) : "";
check("invalid tier raises 'invalid tier'", /invalid tier/i.test(tierMsg), tierMsg.slice(0, 160));
check("invalid tier error code is 22023", tierErr?.code === "22023" || /22023/.test(tierMsg),
  `code=${tierErr?.code ?? "null"}`);

// Valid tier still records payment and stores the tier.
const pay = await asRole(ids.globalAdmin, "authenticated",
  "SELECT public.admin_manage_org_billing($1,'record_payment',$2::jsonb) AS r",
  [ids.freshOrg, JSON.stringify({ amount_zar: 100, payment_method: "eft", tier: "premium" })]);
check("valid tier record_payment ok", pay.rows[0].r.ok === true);
const sub = await db.query(
  "SELECT tier FROM public.subscriptions WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 1",
  [ids.freshOrg]);
check("valid tier stored on subscription", sub.rows[0]?.tier === "premium", JSON.stringify(sub.rows[0] ?? null));

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

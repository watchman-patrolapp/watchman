// trial_subscription_modes PGlite tests.
// Run: cd platform/supabase/tests && npm ci && node trial_subscription_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(
  path.join(here, "../migrations/20261213200000_trial_and_subscription_modes.sql"), "utf8");

const ids = {
  resident: "b0000000-0000-4000-8000-000000000001",
  patroller: "b0000000-0000-4000-8000-000000000002",
  nwAdmin: "b0000000-0000-4000-8000-000000000003",
  orgAAdmin: "b0000000-0000-4000-8000-000000000004",
  globalAdmin: "c0000000-0000-4000-8000-000000000001",
  platformStaff: "c0000000-0000-4000-8000-000000000003",
  sponsoredOrg: "d0000000-0000-4000-8000-000000000001",
  trialOrg: "d0000000-0000-4000-8000-000000000002",
  trialSoonOrg: "d0000000-0000-4000-8000-000000000003",
  activeOrg: "d0000000-0000-4000-8000-000000000004",
  graceOrg: "d0000000-0000-4000-8000-000000000005",
  expiredOrg: "d0000000-0000-4000-8000-000000000006",
  pendingOrg: "d0000000-0000-4000-8000-000000000007",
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
  tier text NOT NULL, amount_zar integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
  payment_status text NOT NULL DEFAULT 'pending', payment_method text,
  invoice_url text, notes text, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
GRANT USAGE ON SCHEMA public, auth TO authenticated, service_role, anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`;

// Orgs seeded against the PRE-migration schema. trial/grace/expired/active get
// dated rows only after the migration adds those columns (see post-seed below);
// pendingOrg exercises the safe backfill (trial_started_at NULL + pending).
const seedSql = `
INSERT INTO auth.users (id) VALUES
  ('${ids.resident}'),('${ids.patroller}'),('${ids.nwAdmin}'),('${ids.orgAAdmin}'),
  ('${ids.globalAdmin}'),('${ids.platformStaff}');
INSERT INTO public.users (id, role, platform_role) VALUES
  ('${ids.resident}','resident','none'),
  ('${ids.patroller}','patroller','none'),
  ('${ids.nwAdmin}','nw_admin','none'),
  ('${ids.orgAAdmin}','nw_admin','none'),
  ('${ids.globalAdmin}','admin','none'),
  ('${ids.platformStaff}','resident','platform_support');
INSERT INTO public.platform_billing_catalog (id, trial_months) VALUES ('default', 2);
INSERT INTO public.organizations (id, name, annual_fee_status, subscription_expires_at) VALUES
  ('${ids.pendingOrg}','Pending Pilot NHW','pending',NULL),
  ('${ids.sponsoredOrg}','Sponsored NHW','pending',NULL),
  ('${ids.trialOrg}','Trial NHW','pending',NULL),
  ('${ids.trialSoonOrg}','Trial Soon NHW','pending',NULL),
  ('${ids.activeOrg}','Active NHW','paid', now() + interval '6 months'),
  ('${ids.graceOrg}','Grace NHW','pending',NULL),
  ('${ids.expiredOrg}','Expired NHW','pending',NULL);
INSERT INTO public.organization_members (organization_id, user_id, member_role) VALUES
  ('${ids.trialSoonOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.trialSoonOrg}','${ids.resident}','resident'),
  ('${ids.trialSoonOrg}','${ids.patroller}','patroller'),
  ('${ids.graceOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.sponsoredOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.trialOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.activeOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.expiredOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.pendingOrg}','${ids.nwAdmin}','nw_admin'),
  ('${ids.sponsoredOrg}','${ids.orgAAdmin}','nw_admin');
`;

const postSeedSql = `
UPDATE public.organizations SET is_free_sponsored = true, sponsored_note = 'Test sponsor'
  WHERE id = '${ids.sponsoredOrg}';
UPDATE public.organizations SET trial_started_at = now() - interval '1 month',
    trial_ends_at = now() + interval '5 months' WHERE id = '${ids.trialOrg}';
UPDATE public.organizations SET trial_started_at = now() - interval '5 months',
    trial_ends_at = now() + interval '10 days' WHERE id = '${ids.trialSoonOrg}';
UPDATE public.organizations SET trial_started_at = now() - interval '6 months',
    trial_ends_at = now() - interval '2 days' WHERE id = '${ids.graceOrg}';
UPDATE public.organizations SET trial_started_at = now() - interval '7 months',
    trial_ends_at = now() - interval '40 days' WHERE id = '${ids.expiredOrg}';
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
await db.exec(stubSql);
await db.exec(seedSql);
await db.exec(migration);
await db.exec(migration); // idempotent re-run
check("migration applies twice (idempotent)", true);
await db.exec(postSeedSql);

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
const ent = (sql) => sql;
// Default catalog lifted to 6 trial months, grace 14, bands present.
const cat = await db.query("SELECT trial_months, grace_days, nw_fee_bands FROM public.platform_billing_catalog WHERE id='default'");
check("catalog trial_months lifted to 6", cat.rows[0].trial_months === 6);
check("catalog grace_days = 14", cat.rows[0].grace_days === 14);
check("catalog NW bands seeded", Array.isArray(cat.rows[0].nw_fee_bands) && cat.rows[0].nw_fee_bands.length === 3);

// Backfill: pending pilot got a future trial window.
const backfill = await db.query(`SELECT trial_started_at IS NOT NULL AS s, trial_ends_at > now() AS f FROM public.organizations WHERE id='${ids.pendingOrg}'`);
check("pending org backfilled with future trial", backfill.rows[0].s && backfill.rows[0].f);

// State transitions.
for (const [label, org, expected] of [
  ["sponsored", ids.sponsoredOrg, "sponsored"],
  ["trial", ids.trialOrg, "trial"],
  ["active", ids.activeOrg, "active"],
  ["grace", ids.graceOrg, "grace"],
  ["expired_readonly", ids.expiredOrg, "expired_readonly"],
]) {
  const r = await asRole(ids.nwAdmin, "authenticated",
    "SELECT public.get_org_billing_entitlement($1) AS e", [org]);
  check(`state ${label}`, r.rows[0].e.billing_state === expected, JSON.stringify(r.rows[0].e.billing_state));
  check(`state ${label} is_writable`, r.rows[0].e.is_writable === (expected !== "expired_readonly"));
}

// Banner: nw_admin on trial-soon (<=14d) sees it; resident/patroller never do.
for (const [label, uid, expected] of [
  ["nw_admin (trial<=14d)", ids.nwAdmin, true],
  ["resident", ids.resident, false],
  ["patroller", ids.patroller, false],
]) {
  const r = await asRole(uid, "authenticated",
    "SELECT public.get_org_billing_entitlement($1) AS e", [ids.trialSoonOrg]);
  check(`show_banner ${label} = ${expected}`, r.rows[0].e.show_banner === expected);
}
const graceAdmin = await asRole(ids.nwAdmin, "authenticated",
  "SELECT public.get_org_billing_entitlement($1) AS e", [ids.graceOrg]);
check("nw_admin sees banner in grace", graceAdmin.rows[0].e.show_banner === true);

// Writable helper.
const wExpired = await asRole(ids.nwAdmin, "authenticated", "SELECT public.org_is_billing_writable($1) AS w", [ids.expiredOrg]);
const wTrial = await asRole(ids.nwAdmin, "authenticated", "SELECT public.org_is_billing_writable($1) AS w", [ids.trialOrg]);
check("org_is_billing_writable(expired)=false", wExpired.rows[0].w === false);
check("org_is_billing_writable(trial)=true", wTrial.rows[0].w === true);

// Non-staff rejected: RPC + audit log read/write.
for (const [label, uid] of [["resident", ids.resident], ["nw_admin", ids.nwAdmin], ["patroller", ids.patroller]]) {
  let rejected = false;
  try {
    await asRole(uid, "authenticated",
      "SELECT public.admin_manage_org_billing($1,'toggle_free',$2::jsonb)", [ids.trialOrg, '{"is_free_sponsored":true}']);
  } catch { rejected = true; }
  check(`${label} rejected from admin_manage_org_billing`, rejected);

  const rows = await asRole(uid, "authenticated", "SELECT count(*)::int AS n FROM public.billing_audit_log");
  check(`${label} sees no billing_audit_log rows`, rows.rows[0].n === 0);

  let insertBlocked = false;
  try {
    await asRole(uid, "authenticated",
      "INSERT INTO public.billing_audit_log (organization_id, actor_user_id, action) VALUES ($1,$2,'x')", [ids.trialOrg, uid]);
  } catch { insertBlocked = true; }
  check(`${label} cannot INSERT billing_audit_log`, insertBlocked);
}

// anon: function execution revoked.
let anonBlocked = false;
try { await asRole(null, "anon", "SELECT public.get_org_billing_entitlement($1)", [ids.trialOrg]); }
catch { anonBlocked = true; }
check("anon cannot execute get_org_billing_entitlement", anonBlocked);

// Staff flows (global admin + platform staff).
async function manage(uid, org, action, payload) {
  const r = await asRole(uid, "authenticated",
    "SELECT public.admin_manage_org_billing($1,$2,$3::jsonb) AS r", [org, action, JSON.stringify(payload)]);
  return r.rows[0].r;
}
const t1 = await manage(ids.globalAdmin, ids.trialOrg, "toggle_free", { is_free_sponsored: true, sponsored_note: "Theescombe NHW" });
check("staff toggle_free on", t1.is_free_sponsored === true && t1.entitlement.billing_state === "sponsored");
const t2 = await manage(ids.platformStaff, ids.trialOrg, "toggle_free", { is_free_sponsored: false });
check("platform staff toggle_free off", t2.is_free_sponsored === false);

const before = await db.query(`SELECT trial_ends_at FROM public.organizations WHERE id='${ids.graceOrg}'`);
const ext = await manage(ids.globalAdmin, ids.graceOrg, "extend_trial", { months: 3 });
check("staff extend_trial clears grace state", ext.entitlement.billing_state === "trial", ext.entitlement.billing_state);
const after = await db.query(`SELECT trial_ends_at, grace_ends_at FROM public.organizations WHERE id='${ids.graceOrg}'`);
check("extend_trial moved trial_ends_at forward + cleared grace_ends_at",
  new Date(after.rows[0].trial_ends_at) > new Date(before.rows[0].trial_ends_at) && after.rows[0].grace_ends_at === null);

const fee = await manage(ids.globalAdmin, ids.trialOrg, "set_fee_override", { annual_fee_zar: 1800, annual_fee_usd: 100, billing_currency: "USD" });
check("staff set_fee_override ZAR+USD+currency", fee.annual_fee_zar === 1800 && fee.annual_fee_usd === 100 && fee.billing_currency === "USD");

const pay = await manage(ids.globalAdmin, ids.trialOrg, "record_payment",
  { amount_zar: 2500, amount_usd: 140, currency: "USD", payment_method: "paypal", invoice_number: "WM-2026-001", period_months: 12 });
check("staff record_payment PayPal ok", pay.ok === true && pay.amount_usd === 140);
const sub = await db.query(`SELECT currency, amount_usd::float8 AS usd, amount_zar, invoice_number, payment_method, payment_status FROM public.subscriptions WHERE organization_id='${ids.trialOrg}' ORDER BY created_at DESC LIMIT 1`);
check("PayPal subscription stores BOTH USD+ZAR", sub.rows[0].usd === 140 && sub.rows[0].amount_zar === 2500 && sub.rows[0].currency === "USD" && sub.rows[0].invoice_number === "WM-2026-001");
const orgAfterPay = await asRole(ids.globalAdmin, "authenticated", "SELECT public.get_org_billing_entitlement($1) AS e", [ids.trialOrg]);
check("org is active after payment", orgAfterPay.rows[0].e.billing_state === "active");

const inv = await manage(ids.platformStaff, ids.activeOrg, "log_invoice", { invoice_number: "WM-2026-002", currency: "ZAR", amount_zar: 2500 });
check("staff log_invoice ok", inv.ok === true);

const audit = await asRole(ids.globalAdmin, "authenticated",
  "SELECT action FROM public.billing_audit_log ORDER BY created_at, action");
const actions = audit.rows.map((r) => r.action);
check("audit log has toggle_free/extend_trial/set_fee_override/record_payment/log_invoice",
  ["toggle_free", "extend_trial", "set_fee_override", "record_payment", "log_invoice"].every((a) => actions.includes(a)),
  actions.join(","));

// --- Regression: IDOR — Org A admin must not read Org B billing state/dates.
const idor = await asRole(ids.orgAAdmin, "authenticated",
  "SELECT public.get_org_billing_entitlement($1) AS e", [ids.expiredOrg]);
check("IDOR: Org A admin gets neutral default for Org B",
  idor.rows[0].e.billing_state === "active" && idor.rows[0].e.is_writable === true && idor.rows[0].e.show_banner === false);
check("IDOR: no Org B dates leaked",
  idor.rows[0].e.trial_ends_at === null && idor.rows[0].e.paid_until === null && idor.rows[0].e.grace_ends_at === null && idor.rows[0].e.days_remaining === null);
const idorWritable = await asRole(ids.orgAAdmin, "authenticated",
  "SELECT public.org_is_billing_writable($1) AS w", [ids.expiredOrg]);
check("IDOR: org_is_billing_writable(Org B) safely true for outsider", idorWritable.rows[0].w === true);
// Regular (non-admin) member of the org sees state but NO billing dates.
const memberView = await asRole(ids.resident, "authenticated",
  "SELECT public.get_org_billing_entitlement($1) AS e", [ids.trialSoonOrg]);
check("resident member sees no billing dates", memberView.rows[0].e.trial_ends_at === null && memberView.rows[0].e.paid_until === null && memberView.rows[0].e.show_banner === false);

// --- Regression: fresh org starts in trial (insert trigger + created_at fallback).
const freshId = "d0000000-0000-4000-8000-000000000099";
await db.query("INSERT INTO public.organizations (id, name) VALUES ($1,'Fresh NHW')", [freshId]);
const freshRow = await db.query("SELECT trial_started_at IS NOT NULL AS s, trial_ends_at > now() AS f FROM public.organizations WHERE id=$1", [freshId]);
check("insert trigger defaults trial window for new org", freshRow.rows[0].s && freshRow.rows[0].f);
const freshEnt = await asRole(ids.globalAdmin, "authenticated",
  "SELECT public.get_org_billing_entitlement($1) AS e", [freshId]);
check("fresh org starts in 'trial'", freshEnt.rows[0].e.billing_state === "trial");
check("fresh org is_writable + no banner", freshEnt.rows[0].e.is_writable === true && freshEnt.rows[0].e.show_banner === false);
// Even with trial columns nulled (pre-trigger rows), created_at fallback keeps it in trial.
await db.query("UPDATE public.organizations SET trial_started_at=NULL, trial_ends_at=NULL WHERE id=$1", [freshId]);
const fallbackEnt = await asRole(ids.globalAdmin, "authenticated",
  "SELECT public.get_org_billing_entitlement($1) AS e", [freshId]);
check("created_at fallback keeps fresh org in 'trial'", fallbackEnt.rows[0].e.billing_state === "trial" && fallbackEnt.rows[0].e.is_writable === true);

// --- Regression: invalid billing inputs raise 22023 cleanly.
async function expect22023(label, org, action, payload) {
  let code = null; let message = "";
  try {
    await asRole(ids.globalAdmin, "authenticated",
      "SELECT public.admin_manage_org_billing($1,$2,$3::jsonb)", [org, action, JSON.stringify(payload)]);
  } catch (err) {
    code = err.code ?? null;
    message = String(err.message || err);
  }
  check(`${label} raises 22023`, code === "22023" || /22023/.test(message), `code=${code} msg=${message.slice(0, 120)}`);
}
await expect22023("record_payment amount_zar=-100", ids.trialOrg, "record_payment", { amount_zar: -100, payment_method: "eft" });
await expect22023("record_payment amount_zar=0", ids.trialOrg, "record_payment", { amount_zar: 0, payment_method: "eft" });
await expect22023("record_payment period_months=-3", ids.trialOrg, "record_payment", { amount_zar: 100, period_months: -3 });
await expect22023("record_payment period_months=999", ids.trialOrg, "record_payment", { amount_zar: 100, period_months: 999 });
await expect22023("extend_trial months=-12", ids.trialOrg, "extend_trial", { months: -12 });
await expect22023("extend_trial months=0 days=0", ids.trialOrg, "extend_trial", { months: 0 });
await expect22023("set_fee_override annual_fee_zar=-1", ids.trialOrg, "set_fee_override", { annual_fee_zar: -1 });

// toggle_free clears stale sponsored_until + explicit note clearing.
await db.query(`UPDATE public.organizations SET sponsored_until = now() - interval '1 day', sponsored_note='old note' WHERE id='${ids.trialOrg}'`);
const refree = await manage(ids.globalAdmin, ids.trialOrg, "toggle_free", { is_free_sponsored: true });
const stale = await db.query(`SELECT sponsored_until, sponsored_note FROM public.organizations WHERE id='${ids.trialOrg}'`);
check("toggle_free ON clears stale sponsored_until", stale.rows[0].sponsored_until === null);
check("toggle_free ON without note preserves existing note", stale.rows[0].sponsored_note === "old note");
await manage(ids.globalAdmin, ids.trialOrg, "toggle_free", { is_free_sponsored: true, sponsored_note: "" });
const cleared = await db.query(`SELECT sponsored_note FROM public.organizations WHERE id='${ids.trialOrg}'`);
check("toggle_free sponsored_note='' clears note", cleared.rows[0].sponsored_note === null);
await manage(ids.globalAdmin, ids.trialOrg, "toggle_free", { is_free_sponsored: false });

// billing_audit_log privileges: authenticated must not have UPDATE/DELETE/TRUNCATE.
const priv2 = await db.query(
  `SELECT has_table_privilege('authenticated','public.billing_audit_log','UPDATE') AS u,
          has_table_privilege('authenticated','public.billing_audit_log','DELETE') AS d,
          has_table_privilege('authenticated','public.billing_audit_log','TRUNCATE') AS t,
          has_table_privilege('authenticated','public.billing_audit_log','INSERT') AS i`);
check("audit log: authenticated INSERT only (no UPDATE/DELETE/TRUNCATE)",
  priv2.rows[0].i === true && priv2.rows[0].u === false && priv2.rows[0].d === false && priv2.rows[0].t === false);

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

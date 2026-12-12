// play_integrity_checks (Google Play Integrity audit log) PGlite tests.
// Run: cd platform/supabase/tests && npm ci && node play_integrity_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(
  path.join(here, "../migrations/20261212190000_play_integrity_checks.sql"), "utf8");

const ids = {
  patroller: "a0000000-0000-4000-8000-000000000001",
  nwAdmin: "a0000000-0000-4000-8000-000000000002",
  globalAdmin: "c0000000-0000-4000-8000-000000000001",
  techSupport: "c0000000-0000-4000-8000-000000000002",
  platformStaff: "c0000000-0000-4000-8000-000000000003",
};

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid $$;

CREATE TABLE public.users (
  id uuid PRIMARY KEY, role text, platform_role text);
CREATE OR REPLACE FUNCTION public.is_global_app_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
    AND lower(trim(u.role::text)) IN ('admin','technical_support')) $$;
CREATE OR REPLACE FUNCTION public.is_platform_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
    AND u.platform_role IN ('platform_owner','platform_ops','platform_support')) $$;

GRANT USAGE ON SCHEMA public, auth TO authenticated, service_role, anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
`;

const seedSql = `
INSERT INTO auth.users (id) VALUES
  ('${ids.patroller}'), ('${ids.nwAdmin}'), ('${ids.globalAdmin}'),
  ('${ids.techSupport}'), ('${ids.platformStaff}');
INSERT INTO public.users (id, role, platform_role) VALUES
  ('${ids.patroller}','patroller','none'),
  ('${ids.nwAdmin}','nw_admin','none'),
  ('${ids.globalAdmin}','admin','none'),
  ('${ids.techSupport}','technical_support','none'),
  ('${ids.platformStaff}','resident','platform_support');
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

const insertSql =
  `INSERT INTO public.play_integrity_checks
     (user_id, action, mode, passed, reason, app_verdict, device_verdicts, account_verdict, package_name)
   VALUES ($1,'session','log_only',true,'ok','PLAY_RECOGNIZED',ARRAY['MEETS_DEVICE_INTEGRITY'],'LICENSED','za.co.africuz.watchman')
   RETURNING id`;

// service_role (the Edge Function) can insert + read.
const inserted = await asRole(null, "service_role", insertSql, [ids.patroller]);
check("service_role can INSERT play_integrity_checks", inserted.rows.length === 1);
const svcRows = await asRole(null, "service_role",
  "SELECT count(*)::int AS n FROM public.play_integrity_checks");
check("service_role can SELECT play_integrity_checks", svcRows.rows[0].n === 1);

// Invalid mode check constraint is enforced even for service_role.
let badModeRejected = false;
try {
  await asRole(null, "service_role",
    `INSERT INTO public.play_integrity_checks (user_id, action, mode, passed, reason)
     VALUES ($1,'session','bogus',true,'ok')`, [ids.patroller]);
} catch { badModeRejected = true; }
check("invalid mode rejected by CHECK constraint", badModeRejected);

// Global / platform staff: SELECT yes, writes no.
for (const [label, uid] of [
  ["global admin (admin)", ids.globalAdmin],
  ["technical_support", ids.techSupport],
  ["platform staff", ids.platformStaff],
]) {
  const rows = await asRole(uid, "authenticated",
    "SELECT count(*)::int AS n FROM public.play_integrity_checks");
  check(`${label} can SELECT play_integrity_checks`, rows.rows[0].n === 1);

  let insertBlocked = false;
  try { await asRole(uid, "authenticated", insertSql, [uid]); } catch { insertBlocked = true; }
  check(`${label} cannot INSERT play_integrity_checks`, insertBlocked);

  let updateBlocked = false;
  try {
    await asRole(uid, "authenticated",
      "UPDATE public.play_integrity_checks SET passed = false RETURNING id");
  } catch { updateBlocked = true; }
  check(`${label} cannot UPDATE play_integrity_checks`, updateBlocked);

  let deleteBlocked = false;
  try {
    await asRole(uid, "authenticated",
      "DELETE FROM public.play_integrity_checks RETURNING id");
  } catch { deleteBlocked = true; }
  check(`${label} cannot DELETE play_integrity_checks`, deleteBlocked);
}

// Regular patroller + nw_admin: no read, no write.
for (const [label, uid] of [
  ["regular patroller", ids.patroller],
  ["nw_admin", ids.nwAdmin],
]) {
  const rows = await asRole(uid, "authenticated",
    "SELECT count(*)::int AS n FROM public.play_integrity_checks");
  check(`${label} sees no play_integrity_checks rows`, rows.rows[0].n === 0);

  let insertBlocked = false;
  try { await asRole(uid, "authenticated", insertSql, [uid]); } catch { insertBlocked = true; }
  check(`${label} cannot INSERT play_integrity_checks`, insertBlocked);

  let updateBlocked = false;
  try {
    await asRole(uid, "authenticated",
      "UPDATE public.play_integrity_checks SET passed = false RETURNING id");
  } catch { updateBlocked = true; }
  check(`${label} cannot UPDATE play_integrity_checks`, updateBlocked);

  let deleteBlocked = false;
  try {
    await asRole(uid, "authenticated",
      "DELETE FROM public.play_integrity_checks RETURNING id");
  } catch { deleteBlocked = true; }
  check(`${label} cannot DELETE play_integrity_checks`, deleteBlocked);
}

// anon: no privileges at all.
for (const [label, sql] of [
  ["SELECT", "SELECT count(*)::int AS n FROM public.play_integrity_checks"],
  ["INSERT", insertSql.replace("RETURNING id", "")],
  ["UPDATE", "UPDATE public.play_integrity_checks SET passed = false"],
  ["DELETE", "DELETE FROM public.play_integrity_checks"],
]) {
  let blocked = false;
  try { await asRole(null, "anon", sql, label === "INSERT" ? [ids.patroller] : []); }
  catch { blocked = true; }
  check(`anon cannot ${label} play_integrity_checks`, blocked);
}

// Direct privilege assertions.
const priv = await db.query(
  `SELECT has_table_privilege('anon','public.play_integrity_checks','SELECT') AS anon_select,
          has_table_privilege('authenticated','public.play_integrity_checks','SELECT') AS auth_select,
          has_table_privilege('authenticated','public.play_integrity_checks','INSERT') AS auth_insert,
          has_table_privilege('service_role','public.play_integrity_checks','INSERT') AS svc_insert`);
check("anon has no SELECT privilege", priv.rows[0].anon_select === false);
check("authenticated has SELECT privilege (RLS-gated)", priv.rows[0].auth_select === true);
check("authenticated has no INSERT privilege", priv.rows[0].auth_insert === false);
check("service_role has INSERT privilege", priv.rows[0].svc_insert === true);

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

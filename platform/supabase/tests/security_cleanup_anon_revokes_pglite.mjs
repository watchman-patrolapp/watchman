// Security cleanup anon-revokes PGlite tests.
// Run: cd platform/supabase/tests && npm install --no-save @electric-sql/pglite
//      node security_cleanup_anon_revokes_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(
  path.join(here, "../migrations/20261212150000_security_cleanup_anon_revokes.sql"), "utf8");

// Stub signatures mirror Batches 4, 8, and 9 exactly. New functions carry the
// default EXECUTE-to-PUBLIC grant, so the migration's explicit PUBLIC/anon
// revokes are what deny anon below.
const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.invite_org_member(p_organization_id uuid, p_user_id uuid, p_member_role text)
RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
CREATE OR REPLACE FUNCTION public.set_org_member_status(p_organization_id uuid, p_user_id uuid, p_status text)
RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
CREATE OR REPLACE FUNCTION public.admin_set_user_role(p_user_id uuid, p_role text)
RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"ok":true}'::jsonb $$;
CREATE OR REPLACE FUNCTION public.post_sos_chat_message(
  p_incident_id uuid DEFAULT NULL, p_organization_id uuid DEFAULT NULL,
  p_text text DEFAULT NULL, p_sender_name text DEFAULT NULL,
  p_sender_avatar text DEFAULT NULL, p_type text DEFAULT 'text',
  p_location_lat double precision DEFAULT NULL, p_location_lng double precision DEFAULT NULL,
  p_location_address text DEFAULT NULL, p_client_message_id text DEFAULT NULL)
RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
CREATE OR REPLACE FUNCTION public.chat_unread_for_me(p_organization_id uuid DEFAULT NULL, p_visibility text DEFAULT NULL)
RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE OR REPLACE FUNCTION public.chat_unread_for_me()
RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;
CREATE OR REPLACE FUNCTION public.security_partner_can_view()
RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE OR REPLACE FUNCTION public.security_partner_coverage_areas()
RETURNS TABLE (suburb_id uuid, suburb_name text, assignment_type text, organization_id uuid, organization_name text)
LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::text, NULL::text, NULL::uuid, NULL::text WHERE false $$;
CREATE OR REPLACE FUNCTION public.security_partner_assigned_org_ids()
RETURNS SETOF uuid LANGUAGE sql AS $$ SELECT NULL::uuid WHERE false $$;
`;

const calls = [
  ["invite_org_member(uuid, uuid, text)", "SELECT public.invite_org_member(NULL::uuid, NULL::uuid, NULL::text)"],
  ["set_org_member_status(uuid, uuid, text)", "SELECT public.set_org_member_status(NULL::uuid, NULL::uuid, NULL::text)"],
  ["admin_set_user_role(uuid, text)", "SELECT public.admin_set_user_role(NULL::uuid, NULL::text)"],
  ["post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text)",
    "SELECT public.post_sos_chat_message(NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::double precision, NULL::double precision, NULL::text, NULL::text)"],
  ["chat_unread_for_me(uuid, text)", "SELECT public.chat_unread_for_me(NULL::uuid, NULL::text)"],
  ["chat_unread_for_me()", "SELECT public.chat_unread_for_me()"],
  ["security_partner_can_view()", "SELECT public.security_partner_can_view()"],
  ["security_partner_coverage_areas()", "SELECT * FROM public.security_partner_coverage_areas()"],
  ["security_partner_assigned_org_ids()", "SELECT * FROM public.security_partner_assigned_org_ids()"],
];

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
try {
  await db.exec(stubSql);
  console.log("stage: stub ok");
  await db.exec(migrationSql);
  console.log("stage: migration#1 ok");
  await db.exec(migrationSql);
  console.log("stage: migration#2 ok");
} catch (e) {
  console.error(`stage FAILED: ${e.message} (position ${e.position})`);
  throw e;
}
check("migration applies twice (idempotent)", true);

async function canExecuteAs(role, sql) {
  await db.exec("RESET ROLE");
  await db.exec(`SET ROLE ${role}`);
  try {
    await db.query(sql);
    return true;
  } catch {
    return false;
  } finally {
    await db.exec("RESET ROLE");
  }
}

async function hasExecute(role, signature) {
  const r = await db.query(
    "SELECT has_function_privilege($1, $2::regprocedure::oid, 'EXECUTE') AS ok",
    [role, `public.${signature}`]);
  return r.rows[0].ok;
}
// chat_unread_for_me() cannot be called unambiguously alongside the
// (uuid DEFAULT NULL, text DEFAULT NULL) overload, so its EXECUTE privilege
// is checked via has_function_privilege rather than a call.
async function canExecute(role, signature, sql) {
  if (signature === "chat_unread_for_me()") return hasExecute(role, signature);
  return canExecuteAs(role, sql);
}

for (const [signature, sql] of calls) {
  check(`anon cannot execute ${signature}`, !(await canExecute("anon", signature, sql)));
}
for (const [signature, sql] of calls) {
  check(`authenticated can execute ${signature}`, await canExecute("authenticated", signature, sql));
}

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

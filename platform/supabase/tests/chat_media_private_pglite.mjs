// chat-media private rollout (Migration A + guarded Migration B) PGlite tests.
// Run: cd platform/supabase/tests && npm ci && node chat_media_private_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationA = readFileSync(
  path.join(here, "../migrations/20261212160000_chat_media_private_rls.sql"), "utf8");
const migrationB = readFileSync(
  path.join(here, "../migrations/20261212160500_flip_chat_media_bucket_private.sql"), "utf8");

const ids = {
  orgA: "11111111-1111-4111-8111-111111111111",
  orgB: "22222222-2222-4222-8222-222222222222",
  userA: "a0000000-0000-4000-8000-000000000001",
  userB: "b0000000-0000-4000-8000-000000000001",
  userModA: "c0000000-0000-4000-8000-000000000001",
};

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid $$;

CREATE TABLE public.users (id uuid PRIMARY KEY, role text, platform_role text, organization_id uuid, active_organization_id uuid);
CREATE TABLE public.organizations (id uuid PRIMARY KEY, name text);
CREATE TABLE public.organization_members (
  organization_id uuid NOT NULL, user_id uuid NOT NULL, member_role text, status text,
  PRIMARY KEY (organization_id, user_id));
CREATE TABLE public.chat_messages (
  id uuid PRIMARY KEY, sender_id text, sender_name text, text text, type text,
  media_url text, organization_id uuid, visibility text, is_critical boolean,
  created_at timestamptz NOT NULL DEFAULT now());

CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean NOT NULL DEFAULT true);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text NOT NULL, name text NOT NULL, owner_id text, owner uuid);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION storage.foldername(p_name text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_name IS NULL OR position('/' IN p_name) = 0 THEN ARRAY[]::text[]
    ELSE string_to_array(
      substring(p_name FROM 1 FOR char_length(p_name) - char_length(split_part(p_name, '/', -1)) - 1),
      '/')
  END $$;

CREATE OR REPLACE FUNCTION public.try_uuid(p text) RETURNS uuid
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN RETURN p::uuid; EXCEPTION WHEN others THEN RETURN NULL; END $$;
CREATE OR REPLACE FUNCTION public.storage_path_org_id(p_name text) RETURNS uuid
LANGUAGE sql IMMUTABLE AS $$ SELECT public.try_uuid((storage.foldername(p_name))[1]) $$;
CREATE OR REPLACE FUNCTION public.storage_reference_to_path(p_bucket text, p_value text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text; raw text;
BEGIN
  IF p_bucket IS NULL OR p_value IS NULL OR btrim(p_value) = '' THEN RETURN NULL; END IF;
  v := split_part(split_part(btrim(p_value), '#', 1), '?', 1);
  IF position('/' || p_bucket || '/' IN v) > 0 THEN
    raw := regexp_replace(v, '^.*/' || p_bucket || '/', '');
  ELSIF left(v, char_length(p_bucket) + 1) = p_bucket || '/' THEN
    raw := substring(v FROM char_length(p_bucket) + 2);
  ELSIF v ~* '^[a-z][a-z0-9+.-]*:' THEN
    RETURN v;
  ELSE
    raw := regexp_replace(v, '^/+', '');
  END IF;
  IF raw IS NULL OR btrim(raw) = '' OR left(raw, 1) = '/' OR position('..' IN raw) > 0 THEN
    RETURN NULL;
  END IF;
  RETURN raw;
END $$;

CREATE OR REPLACE FUNCTION public.is_global_app_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
    AND lower(trim(u.role::text)) IN ('admin','technical_support')) $$;
CREATE OR REPLACE FUNCTION public.is_platform_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
    AND u.platform_role IN ('platform_owner','platform_ops','platform_support')) $$;
CREATE OR REPLACE FUNCTION public.working_organization_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.active_organization_id FROM public.users u WHERE u.id::text = auth.uid()::text $$;
CREATE OR REPLACE FUNCTION public.current_org_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.working_organization_id() WHERE public.working_organization_id() IS NOT NULL
  UNION
  SELECT om.organization_id FROM public.organization_members om
    WHERE om.user_id::text = auth.uid()::text AND om.status = 'active' AND NOT public.is_global_app_staff()
  UNION
  SELECT u.organization_id FROM public.users u
    WHERE u.id::text = auth.uid()::text AND u.organization_id IS NOT NULL AND NOT public.is_global_app_staff() $$;
CREATE OR REPLACE FUNCTION public.storage_path_in_caller_org(p_name text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.storage_path_org_id(p_name) IS NOT NULL
     AND public.storage_path_org_id(p_name) IN (SELECT public.current_org_ids()) $$;
CREATE OR REPLACE FUNCTION public.is_chat_ops_member() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.users u WHERE u.id::text = auth.uid()::text
      AND replace(lower(trim(u.role::text)), '-', '_') IN
        ('admin','technical_support','nw_admin','committee','patroller','volunteer','investigator','security_admin')) $$;
CREATE OR REPLACE FUNCTION public.can_moderate_resident_content(p_org_id uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(public.is_global_app_staff() OR public.is_platform_staff()
    OR EXISTS (SELECT 1 FROM public.organization_members om
      WHERE om.user_id::text = auth.uid()::text AND om.organization_id = p_org_id
        AND om.status = 'active' AND om.member_role IN ('nw_admin','admin','committee')), false) $$;

GRANT USAGE ON SCHEMA public, auth, storage TO authenticated, service_role, anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA storage TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT SELECT ON storage.buckets TO authenticated, anon;
`;

const seedSql = `
INSERT INTO public.organizations VALUES ('${ids.orgA}','A'), ('${ids.orgB}','B');
INSERT INTO public.users (id, role, organization_id, active_organization_id) VALUES
  ('${ids.userA}','resident','${ids.orgA}','${ids.orgA}'),
  ('${ids.userB}','resident','${ids.orgB}','${ids.orgB}'),
  ('${ids.userModA}','nw_admin','${ids.orgA}','${ids.orgA}');
INSERT INTO public.organization_members VALUES
  ('${ids.orgA}','${ids.userA}','resident','active'),
  ('${ids.orgB}','${ids.userB}','resident','active'),
  ('${ids.orgA}','${ids.userModA}','nw_admin','active');
INSERT INTO storage.buckets (id, name, public) VALUES ('chat-media', 'chat-media', true);
INSERT INTO public.chat_messages (id, sender_id, media_url, organization_id, visibility) VALUES
  ('d0000000-0000-4000-8000-000000000001', '${ids.userA}',
   'https://example.supabase.co/storage/v1/object/public/chat-media/images/legacy-a.jpg',
   '${ids.orgA}', 'resident'),
  ('d0000000-0000-4000-8000-000000000002', '${ids.userB}',
   'https://example.supabase.co/storage/v1/object/public/chat-media/images/legacy-b.jpg',
   '${ids.orgB}', 'resident');
INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES
  ('chat-media', 'images/legacy-a.jpg', '${ids.userA}'),
  ('chat-media', 'images/legacy-b.jpg', '${ids.userB}');
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

async function boot(withMigrationA) {
  const db = new PGlite();
  await db.exec(stubSql);
  await db.exec(seedSql);
  if (withMigrationA) {
    await db.exec(migrationA);
    await db.exec(migrationA); // idempotent re-run
  }
  return db;
}

// ---- Scenario 1: Migration B must refuse before Migration A -----------------
{
  const db = await boot(false);
  let refused = false;
  try { await db.exec(migrationB); } catch { refused = true; }
  check("Migration B refuses to run without Migration A policy", refused);
  const bucket = await db.query("SELECT public FROM storage.buckets WHERE id = 'chat-media'");
  check("bucket still public after refused Migration B", bucket.rows[0].public === true);
  await db.close();
}

// ---- Scenario 2: Migration A policies --------------------------------------
const db = await boot(true);
check("Migration A applies twice (idempotent)", true);

async function asUser(uid, role, sql, params = []) {
  await db.exec("RESET ROLE");
  await db.query("SELECT set_config('test.uid', $1, false)", [uid ?? ""]);
  await db.exec(`SET ROLE ${role}`);
  try { return await db.query(sql, params); }
  finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid', '', false)", []);
  }
}
async function canInsert(uid, name) {
  try {
    await asUser(uid, "authenticated",
      "INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('chat-media', $1, $2)",
      [name, uid]);
    return true;
  } catch { return false; }
}
async function canSelect(uid, name) {
  const r = await asUser(uid, "authenticated",
    "SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'chat-media' AND name = $1", [name]);
  return r.rows[0].n > 0;
}
async function canDelete(uid, name) {
  try {
    // RLS USING(false) deletes zero rows without error, so check RETURNING.
    const r = await asUser(uid, "authenticated",
      "DELETE FROM storage.objects WHERE bucket_id = 'chat-media' AND name = $1 RETURNING id", [name]);
    return r.rows.length > 0;
  } catch { return false; }
}

const imgA = `${ids.orgA}/images/img-a.jpg`;
const voiceA = `${ids.orgA}/voice/voice-a.webm`;
const imgB = `${ids.orgB}/images/img-b.jpg`;

check("same-org member can INSERT org images path", await canInsert(ids.userA, imgA));
check("same-org member can INSERT org voice path", await canInsert(ids.userA, voiceA));
check("same-org member can SELECT own org image", await canSelect(ids.userA, imgA));
check("same-org member can SELECT own org voice note", await canSelect(ids.userA, voiceA));
check("cross-org user cannot INSERT another org's path", !(await canInsert(ids.userA, imgB)));
check("cross-org user cannot SELECT another org's object", await canInsert(ids.userB, imgB) && !(await canSelect(ids.userA, imgB)));
check("org B member can SELECT own org object (sanity)", await canSelect(ids.userB, imgB));

check("legacy images/ object readable by referencing room's org member", await canSelect(ids.userA, "images/legacy-a.jpg"));
check("legacy images/ object denied to another org's member", !(await canSelect(ids.userB, "images/legacy-a.jpg")));
check("legacy org B object readable by org B member", await canSelect(ids.userB, "images/legacy-b.jpg"));
check("legacy insert without org prefix is rejected", !(await canInsert(ids.userA, "images/new.jpg")));
check("path traversal insert is rejected", !(await canInsert(ids.userA, `${ids.orgA}/images/../evil.jpg`)));
check("non-image/voice kind insert is rejected", !(await canInsert(ids.userA, `${ids.orgA}/videos/x.mp4`)));

check("owner can DELETE own org object", await canDelete(ids.userA, voiceA));
check("cross-org user cannot DELETE another org's object", !(await canDelete(ids.userB, imgA)));
check("org moderator can DELETE a member's org object", await canDelete(ids.userModA, imgA));

// anon cannot execute any new helper.
for (const sig of [
  "public.storage_chat_media_readable(text)",
  "public.storage_chat_media_writable(text)",
  "public.storage_chat_media_deletable(text, text)",
  "public.storage_chat_legacy_media_readable(text)",
]) {
  const r = await db.query("SELECT has_function_privilege('anon', $1, 'EXECUTE') AS ok", [sig]);
  check(`anon lacks EXECUTE on ${sig}`, r.rows[0].ok === false);
}
let anonCallBlocked = false;
try {
  await asUser(null, "anon", "SELECT public.storage_chat_media_readable($1) AS ok", [`${ids.orgA}/images/x.jpg`]);
} catch { anonCallBlocked = true; }
check("anon calling storage_chat_media_readable is blocked", anonCallBlocked);

let anonSelectBlocked = false;
try {
  await asUser(null, "anon", "SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'chat-media'");
} catch { anonSelectBlocked = true; }
check("anon cannot SELECT chat-media objects", anonSelectBlocked);

// Bucket must still be public after Migration A (clients deploy first).
{
  const bucket = await db.query("SELECT public FROM storage.buckets WHERE id = 'chat-media'");
  check("Migration A leaves bucket public", bucket.rows[0].public === true);
}

// ---- Migration B on the migrated schema -------------------------------------
await db.exec(migrationB);
await db.exec(migrationB); // idempotent re-run
{
  const bucket = await db.query("SELECT public FROM storage.buckets WHERE id = 'chat-media'");
  check("Migration B flips chat-media public = false", bucket.rows[0].public === false);
}
check("org member can still SELECT signed-path object after flip", await canSelect(ids.userA, "images/legacy-a.jpg"));
check("cross-org still denied after flip", !(await canSelect(ids.userB, "images/legacy-a.jpg")));

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

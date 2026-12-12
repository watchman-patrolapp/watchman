// avatars private rollout (Migration A + guarded Migration B) PGlite tests.
// Run: cd platform/supabase/tests && npm ci && node avatars_private_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationA = readFileSync(
  path.join(here, "../migrations/20261212170000_avatars_private_rls.sql"), "utf8");
const migrationB = readFileSync(
  path.join(here, "../migrations/20261212170500_flip_avatars_bucket_private.sql"), "utf8");

const ids = {
  orgA: "11111111-1111-4111-8111-111111111111",
  orgB: "22222222-2222-4222-8222-222222222222",
  userA: "a0000000-0000-4000-8000-000000000001",
  userA2: "a0000000-0000-4000-8000-000000000002",
  userB: "b0000000-0000-4000-8000-000000000001",
  staff: "c0000000-0000-4000-8000-000000000001",
};

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid $$;

CREATE TABLE public.users (
  id uuid PRIMARY KEY, role text, platform_role text, avatar_url text,
  organization_id uuid, active_organization_id uuid);
CREATE TABLE public.organizations (id uuid PRIMARY KEY, name text);
CREATE TABLE public.organization_members (
  organization_id uuid NOT NULL, user_id uuid NOT NULL, member_role text, status text,
  PRIMARY KEY (organization_id, user_id));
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

GRANT USAGE ON SCHEMA public, auth, storage TO authenticated, service_role, anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA storage TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT SELECT ON storage.buckets TO authenticated, anon;
`;

const seedSql = `
INSERT INTO public.organizations VALUES ('${ids.orgA}','A'), ('${ids.orgB}','B');
INSERT INTO public.users (id, role, avatar_url, organization_id, active_organization_id) VALUES
  ('${ids.userA}','resident',
   'https://example.supabase.co/storage/v1/object/public/avatars/${ids.userA}-111.jpg',
   '${ids.orgA}','${ids.orgA}'),
  ('${ids.userA2}','resident',
   'https://example.supabase.co/storage/v1/object/public/avatars/legacy-xyz.jpg',
   '${ids.orgA}','${ids.orgA}'),
  ('${ids.userB}','resident','${ids.userB}/avatar.jpg','${ids.orgB}','${ids.orgB}'),
  ('${ids.staff}','admin',NULL,'${ids.orgA}','${ids.orgA}');
INSERT INTO public.organization_members VALUES
  ('${ids.orgA}','${ids.userA}','resident','active'),
  ('${ids.orgA}','${ids.userA2}','resident','active'),
  ('${ids.orgB}','${ids.userB}','resident','active');
INSERT INTO storage.buckets (id, name, public) VALUES ('avatars', 'avatars', true);
INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES
  ('avatars', '${ids.userA}-111.jpg', '${ids.userA}'),
  ('avatars', 'legacy-xyz.jpg', '${ids.userA2}'),
  ('avatars', '${ids.userB}/avatar.jpg', '${ids.userB}');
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
  const bucket = await db.query("SELECT public FROM storage.buckets WHERE id = 'avatars'");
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
async function canInsert(uid, name, ownerId = uid) {
  try {
    await asUser(uid, "authenticated",
      "INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('avatars', $1, $2)",
      [name, ownerId]);
    return true;
  } catch { return false; }
}
async function canSelect(uid, name) {
  const r = await asUser(uid, "authenticated",
    "SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'avatars' AND name = $1", [name]);
  return r.rows[0].n > 0;
}
async function canDelete(uid, name) {
  try {
    const r = await asUser(uid, "authenticated",
      "DELETE FROM storage.objects WHERE bucket_id = 'avatars' AND name = $1 RETURNING id", [name]);
    return r.rows.length > 0;
  } catch { return false; }
}
async function canUpdate(uid, name, newName) {
  try {
    const r = await asUser(uid, "authenticated",
      "UPDATE storage.objects SET name = $2 WHERE bucket_id = 'avatars' AND name = $1 RETURNING id",
      [name, newName]);
    return r.rows.length > 0;
  } catch { return false; }
}

const newA = `${ids.userA}/avatar.jpg`;
const newB = `${ids.userB}/avatar.jpg`;
const legacyFlatA = `${ids.userA}-111.jpg`;

check("user can INSERT own <user_id>/ avatar", await canInsert(ids.userA, newA));
check("user can SELECT own new avatar", await canSelect(ids.userA, newA));
check("same-org member can SELECT new <user_id>/ avatar", await canSelect(ids.userA2, newA));
check("different-org user cannot SELECT new avatar", !(await canSelect(ids.userB, newA)));
check("owner can SELECT legacy flat avatar", await canSelect(ids.userA, legacyFlatA));
check("same-org member can SELECT legacy flat <userId>-... avatar", await canSelect(ids.userA2, legacyFlatA));
check("different-org user cannot SELECT legacy flat avatar", !(await canSelect(ids.userB, legacyFlatA)));
check("same-org member can SELECT legacy avatar_url-referenced object (no owner prefix)",
  await canSelect(ids.userA, "legacy-xyz.jpg"));
check("different-org user cannot SELECT avatar_url-referenced object",
  !(await canSelect(ids.userB, "legacy-xyz.jpg")));
check("org B owner can SELECT own bare-path avatar (sanity)", await canSelect(ids.userB, newB));
check("global staff can SELECT any avatar", await canSelect(ids.staff, newA));

check("insert under another user's <user_id>/ prefix is rejected", !(await canInsert(ids.userA, newB)));
check("insert with foreign owner_id is rejected", !(await canInsert(ids.userA, `${ids.userA}/x.jpg`, ids.userB)));
check("path traversal insert is rejected", !(await canInsert(ids.userA, `${ids.userA}/../evil.jpg`)));
check("flat insert for another user is rejected", !(await canInsert(ids.userB, legacyFlatA)));

check("owner can UPDATE own avatar path", await canUpdate(ids.userA, newA, `${ids.userA}/avatar2.jpg`));
check("different-org user cannot UPDATE avatar", !(await canUpdate(ids.userB, `${ids.userA}/avatar2.jpg`, `${ids.userB}/stolen.jpg`)));
check("same-org non-owner cannot UPDATE avatar", !(await canUpdate(ids.userA2, `${ids.userA}/avatar2.jpg`, `${ids.userA2}/stolen.jpg`)));

check("different-org user cannot DELETE avatar", !(await canDelete(ids.userB, `${ids.userA}/avatar2.jpg`)));
check("same-org non-owner cannot DELETE avatar", !(await canDelete(ids.userA2, `${ids.userA}/avatar2.jpg`)));
check("global staff can DELETE any avatar", await canDelete(ids.staff, "legacy-xyz.jpg"));
check("owner can DELETE own avatar", await canDelete(ids.userA, `${ids.userA}/avatar2.jpg`));

// anon cannot execute any new helper.
for (const sig of [
  "public.storage_avatar_readable(text)",
  "public.storage_avatar_writable(text)",
  "public.storage_avatar_deletable(text, text)",
  "public.storage_avatar_path_owner(text)",
  "public.storage_shares_org_with_user(uuid)",
]) {
  const r = await db.query("SELECT has_function_privilege('anon', $1, 'EXECUTE') AS ok", [sig]);
  check(`anon lacks EXECUTE on ${sig}`, r.rows[0].ok === false);
}
let anonCallBlocked = false;
try {
  await asUser(null, "anon", "SELECT public.storage_avatar_readable($1) AS ok", [newB]);
} catch { anonCallBlocked = true; }
check("anon calling storage_avatar_readable is blocked", anonCallBlocked);

let anonSelectBlocked = false;
try {
  await asUser(null, "anon", "SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'avatars'");
} catch { anonSelectBlocked = true; }
check("anon cannot SELECT avatars objects", anonSelectBlocked);

// Bucket must still be public after Migration A (clients deploy first).
{
  const bucket = await db.query("SELECT public FROM storage.buckets WHERE id = 'avatars'");
  check("Migration A leaves bucket public", bucket.rows[0].public === true);
}

// ---- Migration B on the migrated schema -------------------------------------
await db.exec(migrationB);
await db.exec(migrationB); // idempotent re-run
{
  const bucket = await db.query("SELECT public FROM storage.buckets WHERE id = 'avatars'");
  check("Migration B flips avatars public = false", bucket.rows[0].public === false);
}
check("same-org member can still SELECT legacy avatar after flip", await canSelect(ids.userA2, legacyFlatA));
check("different-org member still cannot SELECT other org avatar after flip", await canSelect(ids.userA, `${ids.userB}/avatar.jpg`) === false);
check("different-org still denied after flip", !(await canSelect(ids.userB, legacyFlatA)));

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

// Security Batch 13 (F35, F41) PGlite tests for realtime.messages RLS.
// Run: cd platform/supabase/tests && npm install --no-save @electric-sql/pglite
//      node security_batch_13_realtime_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(
  path.join(here, "../migrations/20261212130000_security_batch_13_realtime_channels.sql"), "utf8");

const ids = {
  orgA: "11111111-1111-1111-1111-111111111111",
  orgB: "22222222-2222-2222-2222-222222222222",
  userA: "a0000000-0000-0000-0000-000000000001",
  userB: "b0000000-0000-0000-0000-000000000001",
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
CREATE TABLE public.area_broadcasts (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, headline text, body text,
  hidden_at timestamptz, edited_at timestamptz);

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

-- Mock realtime: messages(topic, extension) + topic() + send() recorder.
CREATE SCHEMA realtime;
CREATE TABLE realtime.messages (topic text, extension text);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
CREATE TABLE realtime.sent_log (payload jsonb, endpoint text, topic text, private boolean);
CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.topic', true), '') $$;
CREATE OR REPLACE FUNCTION realtime.send(p_payload jsonb, p_endpoint text, p_topic text, p_private boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN INSERT INTO realtime.sent_log VALUES (p_payload, p_endpoint, p_topic, p_private); END $$;

GRANT USAGE ON SCHEMA public, realtime, auth TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT EXECUTE ON FUNCTION realtime.topic() TO authenticated, service_role;
`;

const seedSql = `
INSERT INTO public.organizations VALUES ('${ids.orgA}','A'), ('${ids.orgB}','B');
INSERT INTO public.users (id, role, organization_id, active_organization_id) VALUES
  ('${ids.userA}','resident','${ids.orgA}','${ids.orgA}'),
  ('${ids.userB}','resident','${ids.orgB}','${ids.orgB}');
INSERT INTO public.organization_members VALUES
  ('${ids.orgA}','${ids.userA}','resident','active'),
  ('${ids.orgB}','${ids.userB}','resident','active');
INSERT INTO public.area_broadcasts (id, organization_id, headline, body) VALUES
  ('c0000000-0000-0000-0000-000000000001','${ids.orgA}','Hello','Body');
INSERT INTO realtime.messages VALUES
  ('emergency-chat-typing-${ids.orgA}','broadcast'),
  ('emergency-chat-typing-${ids.orgB}','broadcast'),
  ('area-broadcasts-${ids.orgA}','broadcast'),
  ('area-broadcasts-${ids.orgB}','broadcast'),
  ('some-other-topic','broadcast');
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
try {
  await db.exec(stubSql);
  console.log("stage: stub ok");
  await db.exec(seedSql);
  console.log("stage: seed ok");
  await db.exec(migrationSql);
  console.log("stage: migration#1 ok");
  await db.exec(migrationSql);
  console.log("stage: migration#2 ok");
} catch (e) {
  console.error(`stage FAILED: ${e.message} (position ${e.position})`);
  throw e;
}
check("migration applies twice (idempotent)", true);

async function asUser(uid, topic, sql, params = []) {
  await db.exec("RESET ROLE");
  await db.query("SELECT set_config('test.uid', $1, false), set_config('test.topic', $2, false)", [uid ?? "", topic ?? ""]);
  await db.exec("SET ROLE authenticated");
  try { return await db.query(sql, params); }
  finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid', '', false), set_config('test.topic', '', false)", []);
  }
}

const typingA = `emergency-chat-typing-${ids.orgA}`;
const typingB = `emergency-chat-typing-${ids.orgB}`;
const areaA = `area-broadcasts-${ids.orgA}`;
const areaB = `area-broadcasts-${ids.orgB}`;

async function canInsert(uid, topic) {
  try { await asUser(uid, topic, "INSERT INTO realtime.messages (topic, extension) VALUES ($1,'broadcast')", [topic]); return true; }
  catch { return false; }
}
async function canSelect(uid, topic) {
  const r = await asUser(uid, topic, "SELECT count(*)::int AS n FROM realtime.messages WHERE topic = $1", [topic]);
  return r.rows[0].n > 0;
}

check("org A member can INSERT typing A", await canInsert(ids.userA, typingA));
check("org A member can SELECT typing A", await canSelect(ids.userA, typingA));
check("org A member cannot INSERT typing B", !(await canInsert(ids.userA, typingB)));
check("org A member cannot SELECT typing B", !(await canSelect(ids.userA, typingB)));
check("org A member can SELECT area A", await canSelect(ids.userA, areaA));
check("org A member cannot INSERT area A (server-only)", !(await canInsert(ids.userA, areaA)));
check("org A member cannot SELECT area B", !(await canSelect(ids.userA, areaB)));
check("org A member cannot INSERT area B", !(await canInsert(ids.userA, areaB)));
check("org B member can SELECT area B (sanity)", await canSelect(ids.userB, areaB));

// Trigger sends privately.
await db.exec("UPDATE public.area_broadcasts SET hidden_at = now() WHERE id = 'c0000000-0000-0000-0000-000000000001'");
const sent = await db.query("SELECT topic, private FROM realtime.sent_log ORDER BY topic");
check("visibility trigger sends privately on org topic",
  sent.rows.some(r => r.topic === areaA && r.private === true), JSON.stringify(sent.rows));

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

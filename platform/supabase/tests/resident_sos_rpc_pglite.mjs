// Phase 0 / P0-3: resident_send_sos atomic SOS RPC PGlite isolation tests.
// NOT a migration: builds a minimal stub schema (auth.uid, users/
// organizations/memberships, resident_profiles, incidents, sos_alerts,
// chat_messages, and faithful copies of car_working_org /
// working_organization_id / current_org_ids), applies
// platform/supabase/migrations/20261213150000_resident_send_sos.sql TWICE
// (idempotency), then impersonates users and checks:
//   * a successful send atomically creates incident + alert + critical
//     patrol chat row, pinned to the caller and their working org;
//   * dedupe by p_client_id returns already_sent with no duplicate rows
//     (even after the 2-minute window expires and the alert is resolved);
//   * dedupe by the 2-minute active-alert window returns already_sent for
//     a different client_id, and a fresh send succeeds once the window has
//     passed and the earlier alert is resolved;
//   * signed-out callers get {status:'signed_out'} and cross-org /
//     non-member callers get {status:'no_org'}, writing no rows;
//   * anon cannot execute, authenticated/service_role can.
//
// Run:
//   cd platform/supabase/tests
//   npm install --no-save @electric-sql/pglite
//   node resident_sos_rpc_pglite.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(
  path.join(here, "../migrations/20261213150000_resident_send_sos.sql"),
  "utf8"
);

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
  organization_id uuid, active_organization_id uuid, full_name text
);
CREATE TABLE public.organizations (id uuid PRIMARY KEY, name text);
CREATE TABLE public.organization_members (
  organization_id uuid NOT NULL, user_id uuid NOT NULL,
  member_role text, status text, joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE public.resident_profiles (
  user_id uuid PRIMARY KEY, home_address text
);
CREATE TABLE public.incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text, status text, title text, description text,
  submitted_by uuid, submitted_by_name text, reporter_id uuid,
  location text, incident_date timestamptz, submitted_at timestamptz,
  organization_id uuid, latitude double precision, longitude double precision,
  location_accuracy double precision
);
CREATE TABLE public.sos_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid, resident_id uuid NOT NULL, trigger_type text,
  auto_location_accuracy integer, escalation_level integer NOT NULL DEFAULT 0,
  organization_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE TABLE public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id uuid NOT NULL, sender_name text, sender_avatar text, text text,
  type text, is_critical boolean NOT NULL DEFAULT false,
  visibility text, expires_at timestamptz, organization_id uuid,
  location_lat double precision, location_lng double precision,
  location_address text, created_at timestamptz NOT NULL DEFAULT now()
);

-- Faithful stubs of the helpers the migration calls (latest definitions).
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
CREATE OR REPLACE FUNCTION public.car_working_org(p_user_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(
    -- working_organization_id() keys off auth.uid(); in tests the caller IS
    -- p_user_id, so this stays faithful.
    public.working_organization_id(),
    (SELECT u.organization_id FROM public.users u WHERE u.id = p_user_id)
  )
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC;
`;

const ids = {
  orgA: "11111111-1111-1111-1111-111111111111",
  orgB: "22222222-2222-2222-2222-222222222222",
  residentA: "a0000000-0000-0000-0000-000000000001",
  crossOrg: "b0000000-0000-0000-0000-000000000001",
  nonMember: "c0000000-0000-0000-0000-000000000001",
};

const seedSql = `
INSERT INTO public.organizations VALUES
  ('${ids.orgA}', 'Watch A'),
  ('${ids.orgB}', 'Watch B');
INSERT INTO public.users (id, role, organization_id, active_organization_id, full_name) VALUES
  ('${ids.residentA}', 'resident', '${ids.orgA}', '${ids.orgA}', 'Amina Naidoo'),
  -- Working org points at B, but membership/organization only covers A:
  -- car_working_org = B is not in current_org_ids() => no_org.
  ('${ids.crossOrg}', 'resident', '${ids.orgA}', '${ids.orgB}', 'Cross Org'),
  -- No memberships and no organization at all => no_org.
  ('${ids.nonMember}', 'resident', NULL, NULL, 'No Member');
INSERT INTO public.organization_members (organization_id, user_id, member_role, status) VALUES
  ('${ids.orgA}', '${ids.residentA}', 'resident', 'active'),
  ('${ids.orgA}', '${ids.crossOrg}', 'resident', 'active');
INSERT INTO public.resident_profiles (user_id, home_address) VALUES
  ('${ids.residentA}', '12 Palm Street');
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
const count = async (sql, params = []) =>
  (await db.query(sql, params)).rows[0].n;
const send = (uid, params) =>
  asUser(
    uid,
    "SELECT public.resident_send_sos($1,$2,$3,$4,$5) AS v",
    params
  );

// ---- Happy path: one atomic SOS -------------------------------------------
let first;
{
  const r = await send(ids.residentA, [
    -33.9, 25.6, 12.4, "SOS — Amina Naidoo needs help now. Home: 12 Palm Street.", "sos-gesture-1",
  ]);
  first = r.rows[0].v;
  check("send returns status=sent", first?.status === "sent", JSON.stringify(first));
  check("send returns alert_id + incident_id + chat_message_id",
    Boolean(first?.alert_id && first?.incident_id && first?.chat_message_id));

  check("exactly one incident row", (await count("SELECT count(*)::int AS n FROM public.incidents")) === 1);
  check("exactly one sos_alerts row", (await count("SELECT count(*)::int AS n FROM public.sos_alerts")) === 1);
  check("exactly one chat_messages row", (await count("SELECT count(*)::int AS n FROM public.chat_messages")) === 1);

  const alert = (await db.query("SELECT * FROM public.sos_alerts")).rows[0];
  check("alert pinned to caller + working org + client_id",
    alert.resident_id === ids.residentA &&
    alert.organization_id === ids.orgA &&
    alert.client_id === "sos-gesture-1" &&
    alert.incident_id === first.incident_id &&
    alert.trigger_type === "hold");

  const incident = (await db.query("SELECT * FROM public.incidents")).rows[0];
  check("incident is the SOS pinned to caller",
    incident.type === "SOS" &&
    incident.reporter_id === ids.residentA &&
    incident.submitted_by === ids.residentA &&
    incident.organization_id === ids.orgA &&
    incident.latitude === -33.9 && incident.longitude === 25.6 &&
    incident.location === "12 Palm Street");

  const chat = (await db.query("SELECT * FROM public.chat_messages")).rows[0];
  check("chat row is critical patrol SOS from caller",
    chat.sender_id === ids.residentA &&
    chat.is_critical === true &&
    chat.visibility === "patrol" &&
    chat.type === "location" &&
    chat.location_lat === -33.9 &&
    chat.client_message_id === "sos-gesture-1" &&
    chat.organization_id === ids.orgA);
}

// ---- Dedupe by client_id (same gesture replayed) ---------------------------
{
  const r = await send(ids.residentA, [-33.9, 25.6, 12.4, "replay", "sos-gesture-1"]);
  const v = r.rows[0].v;
  check("same client_id returns already_sent with same ids",
    v?.status === "already_sent" && v.alert_id === first.alert_id && v.incident_id === first.incident_id,
    JSON.stringify(v));
  check("no duplicate rows after client_id replay",
    (await count("SELECT count(*)::int AS n FROM public.sos_alerts")) === 1 &&
    (await count("SELECT count(*)::int AS n FROM public.incidents")) === 1 &&
    (await count("SELECT count(*)::int AS n FROM public.chat_messages")) === 1);
}

// ---- Dedupe by 2-minute active-alert window (different client_id) ----------
// (also covered above in spirit: gesture-1 is still inside the window)
{
  const r = await send(ids.residentA, [null, null, null, "second tap", "sos-gesture-2"]);
  const v = r.rows[0].v;
  check("different client_id within 2min returns already_sent",
    v?.status === "already_sent" && v.alert_id === first.alert_id, JSON.stringify(v));
  check("no duplicate rows after 2-minute dedupe",
    (await count("SELECT count(*)::int AS n FROM public.sos_alerts")) === 1);
}

// ---- New send succeeds after window passes + alert resolved ----------------
{
  // Age the first alert out of the window and resolve it (as postgres).
  await db.query(
    "UPDATE public.sos_alerts SET created_at = now() - interval '10 minutes', resolved_at = now() WHERE id = $1",
    [first.alert_id]
  );
  // Even resolved/aged, the same client_id still dedupes (idempotent replay).
  const replay = await send(ids.residentA, [null, null, null, "late replay", "sos-gesture-1"]);
  check("same client_id after resolution still already_sent",
    replay.rows[0].v?.status === "already_sent" && replay.rows[0].v?.alert_id === first.alert_id);
  check("still one alert after late replay",
    (await count("SELECT count(*)::int AS n FROM public.sos_alerts")) === 1);

  const r = await send(ids.residentA, [null, null, null, "SOS — Amina Naidoo needs help now.", "sos-gesture-3"]);
  const v = r.rows[0].v;
  check("fresh gesture after window+resolution sends a new SOS",
    v?.status === "sent" && v.alert_id !== first.alert_id, JSON.stringify(v));
  check("now two alerts / incidents / chats",
    (await count("SELECT count(*)::int AS n FROM public.sos_alerts")) === 2 &&
    (await count("SELECT count(*)::int AS n FROM public.incidents")) === 2 &&
    (await count("SELECT count(*)::int AS n FROM public.chat_messages")) === 2);
  const chat2 = (await db.query(
    "SELECT * FROM public.chat_messages WHERE client_message_id = 'sos-gesture-3'"
  )).rows[0];
  check("no-fix send posts a text chat row",
    chat2?.type === "text" && chat2?.location_lat === null);
}

// ---- Signed-out / cross-org / non-member rejection -------------------------
{
  const before = await count("SELECT count(*)::int AS n FROM public.sos_alerts");

  const signedOut = await send(null, [1, 2, 3, "sos", "sos-anon-1"]);
  check("signed-out caller gets signed_out", signedOut.rows[0].v?.status === "signed_out",
    JSON.stringify(signedOut.rows[0].v));

  const cross = await send(ids.crossOrg, [1, 2, 3, "sos", "sos-cross-1"]);
  check("cross-org caller gets no_org", cross.rows[0].v?.status === "no_org",
    JSON.stringify(cross.rows[0].v));

  const nonMember = await send(ids.nonMember, [1, 2, 3, "sos", "sos-nonmember-1"]);
  check("non-member caller gets no_org", nonMember.rows[0].v?.status === "no_org",
    JSON.stringify(nonMember.rows[0].v));

  check("rejections write no rows",
    (await count("SELECT count(*)::int AS n FROM public.sos_alerts")) === before);
}

// ---- Grants ----------------------------------------------------------------
{
  const sig = "public.resident_send_sos(double precision, double precision, double precision, text, text)";
  const r = await db.query(
    `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon_ok,
            has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_ok,
            has_function_privilege('service_role', $1, 'EXECUTE') AS svc_ok,
            (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure($1)) AS definer`,
    [sig]
  );
  check("anon denied, authenticated + service_role granted, SECURITY DEFINER",
    r.rows[0].anon_ok === false && r.rows[0].auth_ok === true &&
    r.rows[0].svc_ok === true && r.rows[0].definer === true,
    JSON.stringify(r.rows[0]));
}

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

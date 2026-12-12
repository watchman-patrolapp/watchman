// International Places Layer PGlite tests.
// Run: cd platform/supabase/tests && npm ci && node run_pglite_tests.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(
  path.join(here, "../migrations/20261212180000_international_countries_layer.sql"),
  "utf8"
);

const ids = {
  orgZA: "11111111-1111-4111-8111-111111111111",
  admin: "a0000000-0000-4000-8000-000000000001",
  platform: "a0000000-0000-4000-8000-000000000002",
  patroller: "b0000000-0000-4000-8000-000000000001",
  nwAdminUser: "b0000000-0000-4000-8000-000000000002",
};

const stubSql = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
-- pg_trgm ships with live Supabase but not vanilla PGlite; a stub similarity
-- (1 on exact match, else 0) is enough because hits here match by LIKE/prefix.
CREATE OR REPLACE FUNCTION extensions.similarity(a text, b text) RETURNS real
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN a = b THEN 1::real ELSE 0::real END $$;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION public.place_name_key(p_name text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT btrim(regexp_replace(regexp_replace(
    replace(replace(replace(replace(
      translate(
        regexp_replace(lower(btrim(coalesce(p_name, ''))), '\\s*\\([^)]*\\)\\s*$', ''),
        'áàâäãåāăąéèêëēėęíìîïīįóòôöõøōúùûüūųýÿñńçćčšśžźżđ',
        'aaaaaaaaaeeeeeeeiiiiiiooooooouuuuuuyynncccsszzzd'),
      'ß', 'ss'), 'æ', 'ae'), '''', ''), '’', ''),
    '[^a-z0-9]+', ' ', 'g'), '\\s+', ' ', 'g'))
$$;

CREATE TABLE public.users (
  id uuid PRIMARY KEY, role text, platform_role text NOT NULL DEFAULT 'none');
CREATE TABLE public.countries (
  iso2 text PRIMARY KEY CHECK (iso2 ~ '^[A-Z]{2}$'),
  name text NOT NULL, active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.provinces (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z]{2}-[A-Z]{2,3}$'),
  country_iso2 text NOT NULL REFERENCES public.countries (iso2),
  name text NOT NULL, geonames_admin1 text, UNIQUE (country_iso2, name));
CREATE TABLE public.cities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, province text, country text NOT NULL DEFAULT 'South Africa',
  center_lat double precision, center_lng double precision,
  created_at timestamptz NOT NULL DEFAULT now(),
  country_iso2 text NOT NULL DEFAULT 'ZA' REFERENCES public.countries (iso2),
  province_code text REFERENCES public.provinces (code),
  name_key text GENERATED ALWAYS AS (public.place_name_key(name)) STORED,
  status text NOT NULL DEFAULT 'active', source text NOT NULL DEFAULT 'manual',
  population integer NOT NULL DEFAULT 0, near_label text, place_type text);
CREATE TABLE public.city_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_id uuid NOT NULL REFERENCES public.cities (id) ON DELETE CASCADE,
  alias text NOT NULL,
  alias_key text GENERATED ALWAYS AS (public.place_name_key(alias)) STORED,
  kind text NOT NULL DEFAULT 'alternate', created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (city_id, alias_key));
CREATE TABLE public.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text,
  type text NOT NULL DEFAULT 'nw_group', status text NOT NULL DEFAULT 'active',
  city_id uuid REFERENCES public.cities (id));

CREATE OR REPLACE FUNCTION public.is_global_app_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
    AND lower(trim(coalesce(u.role::text,''))) IN ('admin','technical_support')) $$;
CREATE OR REPLACE FUNCTION public.is_platform_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
    AND u.platform_role IN ('platform_owner','platform_ops','platform_support')) $$;
CREATE OR REPLACE FUNCTION public.places_clean_name(p_name text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT left(btrim(regexp_replace(coalesce(p_name, ''), '\\s+', ' ', 'g')), 80) $$;
CREATE OR REPLACE FUNCTION public.search_cities(p_q text, p_limit integer DEFAULT 10)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT '[]'::jsonb $$;

GRANT USAGE ON SCHEMA public, auth, extensions TO anon, authenticated, service_role;
INSERT INTO public.countries (iso2, name, active) VALUES ('ZA', 'South Africa', true);
INSERT INTO public.provinces (code, country_iso2, name, geonames_admin1)
  VALUES ('ZA-EC', 'ZA', 'Eastern Cape', '05');
INSERT INTO public.cities (name, province, province_code, population)
  VALUES ('Gqeberha', 'Eastern Cape', 'ZA-EC', 1050078);
INSERT INTO public.users (id, role, platform_role) VALUES
  ('${ids.admin}', 'admin', 'none'),
  ('${ids.platform}', 'resident', 'platform_owner'),
  ('${ids.patroller}', 'patroller', 'none'),
  ('${ids.nwAdminUser}', 'resident', 'none');
INSERT INTO public.organizations (id, name, type, status, city_id)
  VALUES ('${ids.orgZA}', 'Gqeberha NW', 'nw_group', 'active',
    (SELECT id FROM public.cities WHERE name = 'Gqeberha'));
`;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) failures++;
}

const db = new PGlite();
await db.exec(stubSql);
await db.exec(migration);
await db.exec(migration); // idempotent re-run
check("migration applies twice (idempotent)", true);

async function asUser(uid, role, sql, params = []) {
  await db.exec("RESET ROLE");
  await db.query("SELECT set_config('test.uid', $1, false)", [uid ?? ""]);
  await db.exec(`SET ROLE ${role}`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.uid', '', false)", []);
  }
}
async function expectThrow(name, uid, role, sql, params = []) {
  try {
    await asUser(uid, role, sql, params);
    check(name, false, "did not throw");
  } catch {
    check(name, true);
  }
}

// ZA metadata + starter list
{
  const active = await asUser(null, "anon", "SELECT public.list_active_countries() AS rows");
  const rows = active.rows[0].rows;
  check("list_active_countries callable by anon", Array.isArray(rows));
  check("only ZA active initially", rows.length === 1 && rows[0].iso2 === "ZA", JSON.stringify(rows.map((r) => r.iso2)));
  const za = rows[0];
  check("ZA dial/currency/symbol/emergency metadata",
    za.dial_code === "+27" && za.currency_code === "ZAR" && za.currency_symbol === "R" && za.emergency_number === "10111",
    JSON.stringify(za));
  check("ZA timezone/subdivision/sort metadata",
    za.default_timezone === "Africa/Johannesburg" && za.subdivision_label === "Province" && za.sort_order === 1);
}
{
  const all = await db.query("SELECT iso2, active FROM public.countries ORDER BY iso2");
  check("22 seeded countries", all.rows.length === 22);
  check("starters seeded inactive", all.rows.filter((r) => r.iso2 !== "ZA").every((r) => r.active === false));
}

// Admin RPC gating
await expectThrow("anon denied admin_list_countries", null, "anon", "SELECT public.admin_list_countries()");
await expectThrow("patroller denied admin_list_countries", ids.patroller, "authenticated", "SELECT public.admin_list_countries()");
await expectThrow("nw_admin (watch-local) denied admin_list_countries", ids.nwAdminUser, "authenticated", "SELECT public.admin_list_countries()");
await expectThrow("patroller denied admin_set_country_active", ids.patroller, "authenticated",
  "SELECT public.admin_set_country_active('GB', true)");
await expectThrow("nw_admin denied admin_set_country_active", ids.nwAdminUser, "authenticated",
  "SELECT public.admin_set_country_active('GB', true)");
{
  const r = await asUser(ids.admin, "authenticated", "SELECT public.admin_list_countries() AS rows");
  const rows = r.rows[0].rows;
  check("global admin lists all countries", rows.length === 22);
  const za = rows.find((c) => c.iso2 === "ZA");
  check("admin list carries counts", za.city_count >= 1 && za.watch_count === 1, JSON.stringify(za));
  const gb = rows.find((c) => c.iso2 === "GB");
  check("GB listed inactive with GBP metadata", gb.active === false && gb.currency_code === "GBP" && gb.dial_code === "+44");
}
{
  const r = await asUser(ids.platform, "authenticated", "SELECT public.admin_list_countries() AS rows");
  check("platform staff can list countries", r.rows[0].rows.length === 22);
}

// Disabling the last active country is rejected; enabling GB works
await expectThrow("disabling ZA as last active country rejected", ids.admin, "authenticated",
  "SELECT public.admin_set_country_active('ZA', false)");
{
  const on = await asUser(ids.admin, "authenticated", "SELECT public.admin_set_country_active('GB', true) AS row");
  check("admin activates GB", on.rows[0].row.active === true && on.rows[0].row.iso2 === "GB");
  const active = await asUser(null, "anon", "SELECT public.list_active_countries() AS rows");
  check("GB appears in active list ordered after ZA",
    active.rows[0].rows.map((c) => c.iso2).join(",") === "ZA,GB", JSON.stringify(active.rows[0].rows.map((c) => c.iso2)));
}

// register_or_find_city_for_country
await expectThrow("anon denied register_or_find_city_for_country", null, "anon",
  "SELECT public.register_or_find_city_for_country('GB', 'Nowhereville')");
await expectThrow("inactive country rejected for city registration", ids.patroller, "authenticated",
  "SELECT public.register_or_find_city_for_country('US', 'Springfield')");
await expectThrow("unknown country rejected for city registration", ids.patroller, "authenticated",
  "SELECT public.register_or_find_city_for_country('XX', 'Springfield')");
let gbCityId;
{
  const r = await asUser(ids.patroller, "authenticated",
    "SELECT public.register_or_find_city_for_country('GB', 'London-testville', 'Greater London', 51.5074, -0.1278) AS row");
  const row = r.rows[0].row;
  gbCityId = row.id;
  check("city created in active GB", Boolean(gbCityId) && row.created === true && row.country_iso2 === "GB", JSON.stringify(row));
  check("created city carries lat/lng + subdivision", row.lat === 51.5074 && row.province === "Greater London");

  const again = await asUser(ids.admin, "authenticated",
    "SELECT public.register_or_find_city_for_country('gb', 'london-testville', 'Greater London') AS row");
  check("registration idempotent on country+name_key", again.rows[0].row.id === gbCityId && again.rows[0].row.created === false);
}
// A watch in the GB city shows up in admin counts
await db.query(
  "INSERT INTO public.organizations (name, type, status, city_id) VALUES ('Testville NW', 'nw_group', 'active', $1)",
  [gbCityId]
);
{
  const r = await asUser(ids.admin, "authenticated", "SELECT public.admin_list_countries() AS rows");
  const gb = r.rows[0].rows.find((c) => c.iso2 === "GB");
  check("GB admin counts include created city + watch", gb.city_count === 1 && gb.watch_count === 1, JSON.stringify(gb));
}

// search_cities scoping (default ZA must not leak GB)
{
  const zaDefault = await asUser(null, "anon", "SELECT public.search_cities('London-testville', 10) AS rows");
  check("default (ZA) search does not leak GB city", zaDefault.rows[0].rows.length === 0);
  const gbSearch = await asUser(null, "anon", "SELECT public.search_cities('London-testville', 10, 'GB') AS rows");
  const hits = gbSearch.rows[0].rows;
  check("GB-scoped search finds city with country_iso2",
    hits.length === 1 && hits[0].country_iso2 === "GB" && hits[0].name === "London-testville", JSON.stringify(hits));
  const all = await asUser(null, "anon", "SELECT public.search_cities('London-testville', 10, NULL) AS rows");
  check("NULL country searches all active countries", all.rows[0].rows.length === 1);
  const zaHit = await asUser(null, "anon", "SELECT public.search_cities('Gqeberha', 10) AS rows");
  check("existing ZA callers unchanged (2-arg shape via defaults)",
    zaHit.rows[0].rows.length === 1 && zaHit.rows[0].rows[0].country_iso2 === "ZA");
}

// Disabling ZA while GB is active is allowed; disabling last (GB) then rejected
{
  const off = await asUser(ids.admin, "authenticated", "SELECT public.admin_set_country_active('ZA', false) AS row");
  check("ZA can be disabled while GB active", off.rows[0].row.active === false);
  await expectThrow("disabling the now-last active country (GB) rejected", ids.admin, "authenticated",
    "SELECT public.admin_set_country_active('GB', false)");
  await asUser(ids.admin, "authenticated", "SELECT public.admin_set_country_active('ZA', true)");
  await asUser(ids.admin, "authenticated", "SELECT public.admin_set_country_active('GB', false)");
  const active = await asUser(null, "anon", "SELECT public.list_active_countries() AS rows");
  check("back to ZA-only active", active.rows[0].rows.map((c) => c.iso2).join(",") === "ZA");
}

// Privilege audit: anon cannot execute admin/write RPCs
for (const sig of [
  "public.admin_list_countries()",
  "public.admin_set_country_active(text, boolean)",
  "public.register_or_find_city_for_country(text, text, text, double precision, double precision)",
]) {
  const r = await db.query("SELECT has_function_privilege('anon', $1, 'EXECUTE') AS ok", [sig]);
  check(`anon lacks EXECUTE on ${sig}`, r.rows[0].ok === false);
}
for (const sig of ["public.list_active_countries()", "public.search_cities(text, integer, text)"]) {
  const r = await db.query("SELECT has_function_privilege('anon', $1, 'EXECUTE') AS ok", [sig]);
  check(`anon retains EXECUTE on ${sig}`, r.rows[0].ok === true);
}

// Re-running preserves a live toggle (GB stayed off above; turn it on, re-run, still on)
await asUser(ids.admin, "authenticated", "SELECT public.admin_set_country_active('GB', true)");
await db.exec(migration);
{
  const gb = await db.query("SELECT active FROM public.countries WHERE iso2 = 'GB'");
  check("re-run preserves live admin toggle", gb.rows[0].active === true);
  const zaCount = await db.query("SELECT dial_code FROM public.countries WHERE iso2 = 'ZA'");
  check("re-run keeps ZA metadata", zaCount.rows[0].dial_code === "+27");
}

await db.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

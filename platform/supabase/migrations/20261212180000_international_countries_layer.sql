-- International Places Layer: multi-country reference data on top of the SA places schema.
--
-- * South Africa (ZA) stays active/default with its exact existing metadata; when ZA is the
--   only active country the web UI shows no country picker (zero friction for SA today).
-- * A curated starter list of countries is seeded inactive. Re-running preserves any live
--   `active` toggle (ON CONFLICT updates metadata only, never `active`).
-- * No country/province/city admin roles: only global app staff (admin / technical_support)
--   or platform staff may list/toggle countries. Each watch keeps its own nw_admin.
-- * search_cities gains p_country_iso2 (DEFAULT 'ZA', so existing callers are unchanged)
--   and returns country_iso2. Passing NULL searches every active country.
-- Additive and idempotent; safe to run more than once.

-- ---------------------------------------------------------------------------
-- Pre-check
-- ---------------------------------------------------------------------------
DO $pre$
DECLARE
  missing text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('countries', 'iso2'), ('countries', 'name'), ('countries', 'active'),
      ('cities', 'id'), ('cities', 'name'), ('cities', 'province'), ('cities', 'country'),
      ('cities', 'center_lat'), ('cities', 'center_lng'), ('cities', 'country_iso2'),
      ('cities', 'name_key'), ('cities', 'status'), ('cities', 'created_at'),
      ('organizations', 'id'), ('organizations', 'type'), ('organizations', 'status'),
      ('organizations', 'city_id'),
      ('users', 'id'), ('users', 'role'), ('users', 'platform_role')
    ) AS t(tbl, col)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = r.tbl AND c.column_name = r.col
    ) THEN
      missing := missing || format('%s.%s column', r.tbl, r.col);
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM (VALUES
      ('public.place_name_key(text)'),
      ('public.places_clean_name(text)'),
      ('public.is_global_app_staff()'),
      ('public.is_platform_staff()')
    ) AS t(sig)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN
      missing := missing || (r.sig || ' function');
    END IF;
  END LOOP;

  -- search_cities may already be the 3-arg form when this migration is re-run.
  IF to_regprocedure('public.search_cities(text, integer)') IS NULL
     AND to_regprocedure('public.search_cities(text, integer, text)') IS NULL THEN
    missing := missing || 'public.search_cities function'::text;
  END IF;

  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'International countries layer: not applied, missing %. Nothing was changed.',
      array_to_string(missing, ', ');
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- Country metadata columns (ZA defaults; existing rows keep current behaviour)
-- ---------------------------------------------------------------------------
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS dial_code text NOT NULL DEFAULT '+27';
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS currency_code text NOT NULL DEFAULT 'ZAR';
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS currency_symbol text NOT NULL DEFAULT 'R';
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS default_timezone text NOT NULL DEFAULT 'Africa/Johannesburg';
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS emergency_number text NOT NULL DEFAULT '10111';
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS subdivision_label text NOT NULL DEFAULT 'Province';
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 100;

CREATE INDEX IF NOT EXISTS countries_active_sort_idx
  ON public.countries (sort_order, name) WHERE active;

-- South Africa: exact metadata, always active by default.
INSERT INTO public.countries (iso2, name, active, dial_code, currency_code, currency_symbol,
                              default_timezone, emergency_number, subdivision_label, sort_order)
VALUES ('ZA', 'South Africa', true, '+27', 'ZAR', 'R',
        'Africa/Johannesburg', '10111', 'Province', 1)
ON CONFLICT (iso2) DO UPDATE SET
  name = EXCLUDED.name,
  dial_code = EXCLUDED.dial_code,
  currency_code = EXCLUDED.currency_code,
  currency_symbol = EXCLUDED.currency_symbol,
  default_timezone = EXCLUDED.default_timezone,
  emergency_number = EXCLUDED.emergency_number,
  subdivision_label = EXCLUDED.subdivision_label,
  sort_order = EXCLUDED.sort_order;
-- Note: the ZA upsert above deliberately does not touch `active` on conflict either;
-- the INSERT only sets it for a brand-new row. Re-assert ZA active explicitly:
UPDATE public.countries SET active = true WHERE iso2 = 'ZA';

-- ---------------------------------------------------------------------------
-- Curated starter countries, inactive by default. ON CONFLICT updates metadata
-- only and preserves any existing `active` flag (a live admin toggle is never
-- flipped by re-running this migration).
-- ---------------------------------------------------------------------------
INSERT INTO public.countries (iso2, name, active, dial_code, currency_code, currency_symbol,
                              default_timezone, emergency_number, subdivision_label, sort_order)
VALUES
  ('NA', 'Namibia',            false, '+264', 'NAD', '$',   'Africa/Windhoek',    '10111', 'Region',    10),
  ('BW', 'Botswana',           false, '+267', 'BWP', 'P',   'Africa/Gaborone',    '999',   'District',  11),
  ('ZW', 'Zimbabwe',           false, '+263', 'USD', '$',   'Africa/Harare',      '999',   'Province',  12),
  ('MZ', 'Mozambique',         false, '+258', 'MZN', 'MT',  'Africa/Maputo',      '119',   'Province',  13),
  ('LS', 'Lesotho',            false, '+266', 'LSL', 'L',   'Africa/Maseru',      '112',   'District',  14),
  ('SZ', 'Eswatini',           false, '+268', 'SZL', 'L',   'Africa/Mbabane',     '999',   'Region',    15),
  ('GB', 'United Kingdom',     false, '+44',  'GBP', '£',   'Europe/London',      '999',   'County',    20),
  ('US', 'United States',      false, '+1',   'USD', '$',   'America/New_York',   '911',   'State',     21),
  ('CA', 'Canada',             false, '+1',   'CAD', '$',   'America/Toronto',    '911',   'Province',  22),
  ('AU', 'Australia',          false, '+61',  'AUD', '$',   'Australia/Sydney',   '000',   'State',     23),
  ('NZ', 'New Zealand',        false, '+64',  'NZD', '$',   'Pacific/Auckland',   '111',   'Region',    24),
  ('IE', 'Ireland',            false, '+353', 'EUR', '€',   'Europe/Dublin',      '999',   'County',    25),
  ('KE', 'Kenya',              false, '+254', 'KES', 'KSh', 'Africa/Nairobi',     '999',   'County',    26),
  ('NG', 'Nigeria',            false, '+234', 'NGN', '₦',   'Africa/Lagos',       '112',   'State',     27),
  ('AE', 'United Arab Emirates', false, '+971', 'AED', 'د.إ', 'Asia/Dubai',       '999',   'Emirate',   28),
  ('UZ', 'Uzbekistan',         false, '+998', 'UZS', 'so''m', 'Asia/Tashkent',    '112',   'Region',    29),
  ('DE', 'Germany',            false, '+49',  'EUR', '€',   'Europe/Berlin',      '112',   'State',     30),
  ('NL', 'Netherlands',        false, '+31',  'EUR', '€',   'Europe/Amsterdam',   '112',   'Province',  31),
  ('FR', 'France',             false, '+33',  'EUR', '€',   'Europe/Paris',       '112',   'Region',    32),
  ('ES', 'Spain',              false, '+34',  'EUR', '€',   'Europe/Madrid',      '112',   'Autonomous Community', 33),
  ('PT', 'Portugal',           false, '+351', 'EUR', '€',   'Europe/Lisbon',      '112',   'District',  34)
ON CONFLICT (iso2) DO UPDATE SET
  name = EXCLUDED.name,
  dial_code = EXCLUDED.dial_code,
  currency_code = EXCLUDED.currency_code,
  currency_symbol = EXCLUDED.currency_symbol,
  default_timezone = EXCLUDED.default_timezone,
  emergency_number = EXCLUDED.emergency_number,
  subdivision_label = EXCLUDED.subdivision_label,
  sort_order = EXCLUDED.sort_order;

-- ---------------------------------------------------------------------------
-- list_active_countries(): public reference data for anon/authenticated.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.list_active_countries()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'iso2', c.iso2,
           'name', c.name,
           'active', c.active,
           'dial_code', c.dial_code,
           'currency_code', c.currency_code,
           'currency_symbol', c.currency_symbol,
           'default_timezone', c.default_timezone,
           'emergency_number', c.emergency_number,
           'subdivision_label', c.subdivision_label,
           'sort_order', c.sort_order
         ) ORDER BY c.sort_order, c.name), '[]'::jsonb)
  FROM public.countries c
  WHERE c.active;
$$;
COMMENT ON FUNCTION public.list_active_countries() IS
  'International Places Layer: active countries ordered by sort_order, name. Public reference data (usable on /register).';

REVOKE ALL ON FUNCTION public.list_active_countries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_active_countries() TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_list_countries(): global app staff / platform staff only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_list_countries()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_out jsonb;
BEGIN
  IF NOT (public.is_global_app_staff() OR public.is_platform_staff()) THEN
    RAISE EXCEPTION 'Only global platform staff can manage countries.' USING ERRCODE = '42501';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'iso2', c.iso2,
           'name', c.name,
           'active', c.active,
           'dial_code', c.dial_code,
           'currency_code', c.currency_code,
           'currency_symbol', c.currency_symbol,
           'default_timezone', c.default_timezone,
           'emergency_number', c.emergency_number,
           'subdivision_label', c.subdivision_label,
           'sort_order', c.sort_order,
           'city_count', coalesce(cc.city_count, 0),
           'watch_count', coalesce(wc.watch_count, 0)
         ) ORDER BY c.sort_order, c.name), '[]'::jsonb)
    INTO v_out
  FROM public.countries c
  LEFT JOIN (
    SELECT country_iso2, count(*)::integer AS city_count
    FROM public.cities GROUP BY country_iso2
  ) cc ON cc.country_iso2 = c.iso2
  LEFT JOIN (
    SELECT ci.country_iso2 AS iso2, count(*)::integer AS watch_count
    FROM public.organizations o
    JOIN public.cities ci ON ci.id = o.city_id
    WHERE o.type = 'nw_group'
    GROUP BY ci.country_iso2
  ) wc ON wc.iso2 = c.iso2;

  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION public.admin_list_countries() IS
  'International Places Layer: all countries with city/watch counts, for global app staff / platform staff only.';

REVOKE ALL ON FUNCTION public.admin_list_countries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_list_countries() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_set_country_active(): global app staff / platform staff only.
-- Refuses to disable the last active country (so ZA-only can never strand the app).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_set_country_active(p_iso2 text, p_active boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_iso text := upper(btrim(coalesce(p_iso2, '')));
  v_row record;
  v_active_count integer;
BEGIN
  IF NOT (public.is_global_app_staff() OR public.is_platform_staff()) THEN
    RAISE EXCEPTION 'Only global platform staff can manage countries.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row FROM public.countries WHERE iso2 = v_iso;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown country %.', v_iso USING ERRCODE = '22023';
  END IF;

  IF coalesce(p_active, false) = false AND v_row.active THEN
    SELECT count(*) INTO v_active_count FROM public.countries WHERE active;
    IF v_active_count <= 1 THEN
      RAISE EXCEPTION 'Cannot disable the last active country. Activate another country first.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.countries SET active = coalesce(p_active, false)
  WHERE iso2 = v_iso
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'iso2', v_row.iso2,
    'name', v_row.name,
    'active', v_row.active,
    'dial_code', v_row.dial_code,
    'currency_code', v_row.currency_code,
    'currency_symbol', v_row.currency_symbol,
    'default_timezone', v_row.default_timezone,
    'emergency_number', v_row.emergency_number,
    'subdivision_label', v_row.subdivision_label,
    'sort_order', v_row.sort_order
  );
END;
$$;
COMMENT ON FUNCTION public.admin_set_country_active(text, boolean) IS
  'International Places Layer: toggle a country active/inactive (global staff/platform staff only); never disables the last active country.';

REVOKE ALL ON FUNCTION public.admin_set_country_active(text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_country_active(text, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- search_cities: multi-country. The 2-arg signature is dropped and replaced by
-- a 3-arg version whose defaults keep every existing caller working:
--   search_cities(p_q, p_limit)              -> ZA (unchanged behaviour)
--   search_cities(p_q, p_limit, p_country)   -> that active country
--   search_cities(p_q, p_limit, NULL)        -> every active country
-- Rows now also carry country_iso2 (and country name).
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.search_cities(text, integer);

CREATE OR REPLACE FUNCTION public.search_cities(
  p_q text,
  p_limit integer DEFAULT 10,
  p_country_iso2 text DEFAULT 'ZA'
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  k text := public.place_name_key(left(coalesce(p_q, ''), 80));
  lim integer := least(greatest(coalesce(p_limit, 10), 1), 20);
  v_country text := nullif(upper(btrim(coalesce(p_country_iso2, ''))), '');
  v_out jsonb;
BEGIN
  IF length(k) < 2 THEN
    RETURN '[]'::jsonb;
  END IF;

  WITH live AS (
    SELECT c.id, c.name, c.name_key, c.province_code, c.province, c.country_iso2,
           co.name AS country_name, c.near_label, c.place_type, c.population
    FROM public.cities c
    JOIN public.countries co ON co.iso2 = c.country_iso2 AND co.active
    WHERE c.status = 'active'
      AND (v_country IS NULL OR c.country_iso2 = v_country)
  ),
  hits AS (
    SELECT l.id,
           CASE WHEN l.name_key = k THEN 0
                WHEN l.name_key LIKE k || '%' THEN 1
                WHEN l.name_key LIKE '% ' || k || '%' THEN 2
                ELSE 3 END AS rank,
           similarity(l.name_key, k) AS sim,
           NULL::text AS alias,
           NULL::text AS alias_kind
    FROM live l
    WHERE l.name_key LIKE k || '%'
       OR l.name_key LIKE '% ' || k || '%'
       OR (length(k) >= 3 AND similarity(l.name_key, k) >= 0.4)
    UNION ALL
    SELECT a.city_id,
           CASE WHEN a.alias_key = k THEN 0
                WHEN a.alias_key LIKE k || '%' THEN 1
                WHEN a.alias_key LIKE '% ' || k || '%' THEN 2
                ELSE 3 END,
           similarity(a.alias_key, k),
           a.alias,
           a.kind
    FROM public.city_aliases a
    JOIN live l ON l.id = a.city_id
    WHERE a.alias_key LIKE k || '%'
       OR a.alias_key LIKE '% ' || k || '%'
       OR (length(k) >= 3 AND similarity(a.alias_key, k) >= 0.4)
  ),
  best AS (
    SELECT DISTINCT ON (h.id) h.*
    FROM hits h
    ORDER BY h.id, h.rank, (h.alias IS NOT NULL), h.sim DESC
  ),
  top AS (
    SELECT b.rank, b.alias, b.alias_kind, l.*
    FROM best b
    JOIN live l ON l.id = b.id
    ORDER BY b.rank, l.population DESC, l.name, l.id
    LIMIT lim
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id,
           'name', t.name,
           'province', coalesce(p.name, t.province),
           'subdivision', coalesce(p.name, t.province),
           'province_code', t.province_code,
           'near_label', t.near_label,
           'place_type', t.place_type,
           'country_iso2', t.country_iso2,
           'country', t.country_name,
           'formerly', CASE WHEN t.alias_kind = 'old_name' THEN t.alias END,
           'also_known_as', CASE WHEN t.alias_kind = 'alternate' THEN t.alias END
         ) ORDER BY t.rank, t.population DESC, t.name, t.id), '[]'::jsonb)
    INTO v_out
  FROM top t
  LEFT JOIN public.provinces p ON p.code = t.province_code;

  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION public.search_cities(text, integer, text) IS
  'International Places Layer: cities/towns by name or alias in one active country (default ZA; NULL = all active), biggest first. Returns country_iso2.';

REVOKE ALL ON FUNCTION public.search_cities(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_cities(text, integer, text) TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- register_or_find_city_for_country(): a signed-in person picking a Nominatim
-- fallback city in a newly enabled country gets a clean city row under that
-- active country. Idempotent on (country_iso2, name_key): an advisory lock
-- serialises concurrent registration of the same spelling (South Africa has
-- repeated town names, so no blanket UNIQUE(country_iso2, name_key) is added).
-- Inactive/unknown countries are rejected.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.register_or_find_city_for_country(
  p_country_iso2 text,
  p_name text,
  p_subdivision text DEFAULT NULL,
  p_lat double precision DEFAULT NULL,
  p_lng double precision DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_iso text := upper(btrim(coalesce(p_country_iso2, '')));
  v_name text := public.places_clean_name(p_name);
  v_key text := public.place_name_key(public.places_clean_name(p_name));
  v_sub text := nullif(public.places_clean_name(p_subdivision), '');
  v_country record;
  v_row record;
  v_province_code text;
  v_created boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Please sign in to add your city.' USING ERRCODE = '42501';
  END IF;
  IF length(v_key) < 2 OR length(v_name) < 2 THEN
    RAISE EXCEPTION 'Enter your city''s name (2 to 80 characters).' USING ERRCODE = '22023';
  END IF;
  IF p_lat IS NOT NULL AND (p_lat < -90 OR p_lat > 90) THEN
    RAISE EXCEPTION 'That latitude is out of range.' USING ERRCODE = '22023';
  END IF;
  IF p_lng IS NOT NULL AND (p_lng < -180 OR p_lng > 180) THEN
    RAISE EXCEPTION 'That longitude is out of range.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_country FROM public.countries WHERE iso2 = v_iso;
  IF NOT FOUND OR NOT v_country.active THEN
    RAISE EXCEPTION 'That country is not available yet. Choose South Africa or another listed country.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('city:' || v_iso || ':' || v_key)::bigint);

  SELECT * INTO v_row
  FROM public.cities
  WHERE country_iso2 = v_iso AND name_key = v_key AND status = 'active'
  ORDER BY created_at
  LIMIT 1;

  IF FOUND THEN
    UPDATE public.cities SET
      province = coalesce(nullif(province, ''), v_sub),
      center_lat = coalesce(center_lat, p_lat),
      center_lng = coalesce(center_lng, p_lng)
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  ELSE
    -- Map a known subdivision (ZA provinces) to its code when one exists.
    IF v_sub IS NOT NULL THEN
      SELECT code INTO v_province_code
      FROM public.provinces
      WHERE country_iso2 = v_iso AND lower(name) = lower(v_sub)
      LIMIT 1;
    END IF;

    INSERT INTO public.cities (name, province, province_code, country, country_iso2,
                               center_lat, center_lng, place_type, status, source, population)
    VALUES (v_name, v_sub, v_province_code, v_country.name, v_iso,
            p_lat, p_lng, 'city', 'active', 'manual', 0)
    RETURNING * INTO v_row;
    v_created := true;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'name', v_row.name,
    'province', coalesce(v_row.province, ''),
    'subdivision', coalesce(v_row.province, ''),
    'province_code', coalesce(v_row.province_code, ''),
    'country_iso2', v_row.country_iso2,
    'country', v_row.country,
    'lat', v_row.center_lat,
    'lng', v_row.center_lng,
    'created', v_created
  );
END;
$$;
COMMENT ON FUNCTION public.register_or_find_city_for_country(text, text, text, double precision, double precision) IS
  'International Places Layer: find-or-create a city under an active country (idempotent on country_iso2 + name_key) for signed-in pickers / Nominatim fallback.';

REVOKE ALL ON FUNCTION public.register_or_find_city_for_country(text, text, text, double precision, double precision) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_or_find_city_for_country(text, text, text, double precision, double precision) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Verification
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_count integer;
  v_za record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('dial_code'), ('currency_code'), ('currency_symbol'), ('default_timezone'),
      ('emergency_number'), ('subdivision_label'), ('sort_order')
    ) AS t(col)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'countries' AND column_name = r.col) THEN
      problems := problems || format('countries.%s missing', r.col);
    END IF;
  END LOOP;

  SELECT * INTO v_za FROM public.countries WHERE iso2 = 'ZA';
  IF NOT FOUND THEN
    problems := problems || 'ZA country row missing'::text;
  ELSE
    IF v_za.dial_code <> '+27' OR v_za.currency_code <> 'ZAR' OR v_za.currency_symbol <> 'R'
       OR v_za.default_timezone <> 'Africa/Johannesburg' OR v_za.emergency_number <> '10111'
       OR v_za.subdivision_label <> 'Province' OR v_za.sort_order <> 1 OR NOT v_za.active THEN
      problems := problems || 'ZA country metadata is not the expected SA defaults'::text;
    END IF;
  END IF;

  SELECT count(*) INTO v_count FROM public.countries
  WHERE iso2 IN ('ZA','NA','BW','ZW','MZ','LS','SZ','GB','US','CA','AU','NZ','IE','KE','NG','AE','UZ','DE','NL','FR','ES','PT');
  IF v_count <> 22 THEN
    problems := problems || format('expected 22 seeded countries, found %s', v_count);
  END IF;

  FOR r IN SELECT * FROM (VALUES
    ('public.list_active_countries()', true),
    ('public.admin_list_countries()', false),
    ('public.admin_set_country_active(text, boolean)', false),
    ('public.search_cities(text, integer, text)', true),
    ('public.register_or_find_city_for_country(text, text, text, double precision, double precision)', false)
  ) AS t(sig, anon_ok)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN
      problems := problems || (r.sig || ' missing');
      CONTINUE;
    END IF;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) THEN
      problems := problems || (r.sig || ' is not SECURITY DEFINER');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) cfg
                   WHERE p.oid = to_regprocedure(r.sig) AND cfg LIKE 'search_path=%pg_temp%') THEN
      problems := problems || (r.sig || ' has no search_path with pg_temp');
    END IF;
    IF has_function_privilege('anon', r.sig, 'EXECUTE') <> r.anon_ok THEN
      problems := problems || (r.sig || CASE WHEN r.anon_ok THEN ' not callable by anon' ELSE ' callable by anon' END);
    END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
      problems := problems || (r.sig || ' not callable by signed-in users');
    END IF;
  END LOOP;

  IF to_regprocedure('public.search_cities(text, integer)') IS NOT NULL THEN
    problems := problems || 'old 2-arg search_cities still exists (replace it, do not overload)'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'International countries layer: check failed: %', array_to_string(problems, '; ');
  END IF;
  RAISE NOTICE 'International countries layer: OK';
END
$verify$;

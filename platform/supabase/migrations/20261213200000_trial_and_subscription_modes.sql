-- Trial & Subscription Modes: sponsored orgs, 6-month trials, grace period,
-- ZAR/USD catalog bands, billing audit log, and staff-only billing RPCs.
-- Additive and idempotent. Residents are always free; SOS/emergency flows are
-- never gated by billing state (this migration only computes entitlement).

DO $pre$
BEGIN
  IF to_regclass('public.organizations') IS NULL
     OR to_regclass('public.platform_billing_catalog') IS NULL
     OR to_regclass('public.subscriptions') IS NULL
     OR to_regprocedure('public.is_platform_staff()') IS NULL
     OR to_regprocedure('public.is_global_app_staff()') IS NULL THEN
    RAISE EXCEPTION 'trial_and_subscription_modes: prerequisite tables/helpers missing';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- organizations
-- ---------------------------------------------------------------------------
ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS is_free_sponsored boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sponsored_note text,
  ADD COLUMN IF NOT EXISTS sponsored_until timestamptz,
  ADD COLUMN IF NOT EXISTS trial_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS grace_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS billing_currency text NOT NULL DEFAULT 'ZAR',
  ADD COLUMN IF NOT EXISTS annual_fee_usd integer;

ALTER TABLE public.organizations DROP CONSTRAINT IF EXISTS organizations_billing_currency_check;
ALTER TABLE public.organizations
  ADD CONSTRAINT organizations_billing_currency_check
  CHECK (billing_currency IN ('ZAR', 'USD'));

ALTER TABLE public.organizations DROP CONSTRAINT IF EXISTS organizations_annual_fee_usd_nonneg;
ALTER TABLE public.organizations
  ADD CONSTRAINT organizations_annual_fee_usd_nonneg
  CHECK (annual_fee_usd IS NULL OR annual_fee_usd >= 0);

-- ---------------------------------------------------------------------------
-- platform_billing_catalog
-- ---------------------------------------------------------------------------
ALTER TABLE public.platform_billing_catalog
  ADD COLUMN IF NOT EXISTS grace_days integer NOT NULL DEFAULT 14,
  ADD COLUMN IF NOT EXISTS usd_exchange_rate numeric(10,4) NOT NULL DEFAULT 18.0000,
  ADD COLUMN IF NOT EXISTS nw_fee_bands jsonb NOT NULL DEFAULT '[{"label":"Small","max_patrollers":5,"zar":2500,"usd":140},{"label":"Medium","max_patrollers":20,"zar":3500,"usd":195},{"label":"Large","max_patrollers":null,"zar":5000,"usd":280}]'::jsonb,
  ADD COLUMN IF NOT EXISTS security_fee_bands jsonb NOT NULL DEFAULT '[{"label":"Small","max_patrollers":9,"zar":15000,"usd":835},{"label":"Medium","max_patrollers":30,"zar":25000,"usd":1390},{"label":"Large","max_patrollers":null,"zar":40000,"usd":2220}]'::jsonb,
  ADD COLUMN IF NOT EXISTS issuer_details jsonb NOT NULL DEFAULT '{"issuer_name":"Watchman / Africuz Creative Hub","email":"billing@africuz.co.za","bank_name":"","account_holder":"","account_number":"","branch_code":"","swift_code":"","paypal_email":"","footer_note":"Thank you for supporting community safety."}'::jsonb;

INSERT INTO public.platform_billing_catalog (id) VALUES ('default')
ON CONFLICT (id) DO NOTHING;

-- Preserving custom values already set; only lift a short trial to 6 months.
UPDATE public.platform_billing_catalog
   SET trial_months = 6
 WHERE id = 'default' AND trial_months < 6;

-- ---------------------------------------------------------------------------
-- subscriptions
-- ---------------------------------------------------------------------------
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'ZAR',
  ADD COLUMN IF NOT EXISTS amount_usd numeric(10,2),
  ADD COLUMN IF NOT EXISTS invoice_number text;

ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_currency_check;
ALTER TABLE public.subscriptions
  ADD CONSTRAINT subscriptions_currency_check
  CHECK (currency IN ('ZAR', 'USD'));

-- ---------------------------------------------------------------------------
-- billing_audit_log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  actor_user_id uuid,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS billing_audit_log_created_idx
  ON public.billing_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS billing_audit_log_org_created_idx
  ON public.billing_audit_log (organization_id, created_at DESC);

ALTER TABLE public.billing_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.billing_audit_log TO authenticated;
GRANT ALL ON TABLE public.billing_audit_log TO service_role;

DROP POLICY IF EXISTS "billing_audit_log_staff_select" ON public.billing_audit_log;
CREATE POLICY "billing_audit_log_staff_select"
  ON public.billing_audit_log FOR SELECT TO authenticated
  USING (public.is_platform_staff() OR public.is_global_app_staff());

DROP POLICY IF EXISTS "billing_audit_log_staff_insert" ON public.billing_audit_log;
CREATE POLICY "billing_audit_log_staff_insert"
  ON public.billing_audit_log FOR INSERT TO authenticated
  WITH CHECK (public.is_platform_staff() OR public.is_global_app_staff());

-- ---------------------------------------------------------------------------
-- Safe backfill: existing pending pilots get a fresh 6-month trial window.
-- ---------------------------------------------------------------------------
UPDATE public.organizations
   SET trial_started_at = now(),
       trial_ends_at = now() + interval '6 months'
 WHERE trial_started_at IS NULL
   AND annual_fee_status = 'pending'
   AND is_free_sponsored = false;

-- ---------------------------------------------------------------------------
-- New-org trial defaults: pending non-sponsored orgs start a trial on insert
-- (defense-in-depth with the created_at fallback in get_org_billing_entitlement).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.organizations_trial_defaults()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_trial_months integer := 6;
BEGIN
  IF coalesce(NEW.is_free_sponsored, false) = false
     AND coalesce(NEW.annual_fee_status, 'pending') = 'pending' THEN
    SELECT coalesce(c.trial_months, 6) INTO v_trial_months
      FROM public.platform_billing_catalog c WHERE c.id = 'default';
    IF v_trial_months IS NULL THEN v_trial_months := 6; END IF;
    NEW.trial_started_at := coalesce(NEW.trial_started_at, now());
    NEW.trial_ends_at := coalesce(
      NEW.trial_ends_at,
      NEW.trial_started_at + make_interval(months => v_trial_months)
    );
  END IF;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION public.organizations_trial_defaults() FROM PUBLIC, anon;

DROP TRIGGER IF EXISTS organizations_trial_defaults ON public.organizations;
CREATE TRIGGER organizations_trial_defaults
  BEFORE INSERT ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION public.organizations_trial_defaults();

-- ---------------------------------------------------------------------------
-- get_org_billing_entitlement
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_org_billing_entitlement(p_org_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_org public.organizations%ROWTYPE;
  v_grace_days integer := 14;
  v_trial_months integer := 6;
  v_trial_ends timestamptz;
  v_state text;
  v_effective_expiry timestamptz;
  v_effective_grace_end timestamptz;
  v_days_remaining integer;
  v_is_admin boolean := false;
  v_is_staff boolean := false;
  v_is_member boolean := false;
  v_uid uuid := auth.uid();
BEGIN
  IF p_org_id IS NULL THEN
    RETURN jsonb_build_object(
      'billing_state', 'active', 'is_writable', true,
      'is_free_sponsored', false, 'trial_ends_at', null,
      'paid_until', null, 'grace_ends_at', null,
      'days_remaining', null, 'show_banner', false
    );
  END IF;

  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'billing_state', 'active', 'is_writable', true,
      'is_free_sponsored', false, 'trial_ends_at', null,
      'paid_until', null, 'grace_ends_at', null,
      'days_remaining', null, 'show_banner', false
    );
  END IF;

  SELECT coalesce(c.grace_days, 14), coalesce(c.trial_months, 6)
    INTO v_grace_days, v_trial_months
    FROM public.platform_billing_catalog c WHERE c.id = 'default';
  IF v_grace_days IS NULL THEN v_grace_days := 14; END IF;
  IF v_trial_months IS NULL THEN v_trial_months := 6; END IF;

  -- IDOR guard: caller must be platform/global staff or belong to this org
  -- (active membership row, or users.organization_id). Everyone else gets a
  -- neutral safe default with no org state or dates leaked.
  v_is_staff := public.is_platform_staff() OR public.is_global_app_staff();
  IF NOT v_is_staff AND v_uid IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.organization_members m
       WHERE m.organization_id = p_org_id
         AND m.user_id::text = v_uid::text
         AND m.status = 'active'
    ) OR EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id::text = v_uid::text
         AND u.organization_id = p_org_id
    ) INTO v_is_member;
  END IF;
  IF NOT v_is_staff AND NOT v_is_member THEN
    RETURN jsonb_build_object(
      'billing_state', 'active', 'is_writable', true,
      'is_free_sponsored', false, 'trial_ends_at', null,
      'paid_until', null, 'grace_ends_at', null,
      'days_remaining', null, 'show_banner', false,
      'is_org_admin', false
    );
  END IF;

  v_is_admin := v_is_staff;
  IF NOT v_is_admin AND v_uid IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.organization_members m
       WHERE m.organization_id = p_org_id
         AND m.user_id::text = v_uid::text
         AND m.status = 'active'
         AND lower(trim(m.member_role::text)) IN ('nw_admin', 'admin', 'security_admin')
    ) INTO v_is_admin;
  END IF;
  IF NOT v_is_admin AND v_uid IS NOT NULL THEN
    -- Legacy global role holders without an org-admin membership row.
    SELECT EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id::text = v_uid::text
         AND lower(trim(u.role::text)) IN ('admin')
    ) INTO v_is_admin;
  END IF;

  -- Fall back to created_at + trial months so SQL and JS always agree, even
  -- for orgs created before the insert trigger existed.
  v_trial_ends := coalesce(
    v_org.trial_ends_at,
    CASE WHEN v_org.created_at IS NULL THEN NULL
         ELSE v_org.created_at + make_interval(months => v_trial_months) END
  );
  v_effective_expiry := GREATEST(v_org.subscription_expires_at, v_trial_ends);
  v_effective_grace_end := coalesce(
    v_org.grace_ends_at,
    CASE WHEN v_effective_expiry IS NULL THEN NULL
         ELSE v_effective_expiry + make_interval(days => v_grace_days) END
  );

  IF v_org.is_free_sponsored AND (v_org.sponsored_until IS NULL OR v_org.sponsored_until > now()) THEN
    v_state := 'sponsored';
  ELSIF v_org.annual_fee_status IN ('paid', 'waived')
        AND (v_org.subscription_expires_at IS NULL OR v_org.subscription_expires_at > now()) THEN
    v_state := 'active';
  ELSIF v_trial_ends IS NOT NULL AND v_trial_ends > now() THEN
    v_state := 'trial';
  ELSIF v_effective_expiry IS NOT NULL AND v_effective_expiry <= now()
        AND v_effective_grace_end IS NOT NULL AND now() <= v_effective_grace_end THEN
    v_state := 'grace';
  ELSE
    v_state := 'expired_readonly';
  END IF;

  v_days_remaining := CASE v_state
    WHEN 'sponsored' THEN CASE WHEN v_org.sponsored_until IS NULL THEN NULL
                               ELSE greatest(0, ceil(extract(epoch FROM (v_org.sponsored_until - now())) / 86400)::integer) END
    WHEN 'active' THEN CASE WHEN v_org.subscription_expires_at IS NULL THEN NULL
                            ELSE greatest(0, ceil(extract(epoch FROM (v_org.subscription_expires_at - now())) / 86400)::integer) END
    WHEN 'trial' THEN greatest(0, ceil(extract(epoch FROM (v_trial_ends - now())) / 86400)::integer)
    WHEN 'grace' THEN greatest(0, ceil(extract(epoch FROM (v_effective_grace_end - now())) / 86400)::integer)
    ELSE 0
  END;

  RETURN jsonb_build_object(
    'billing_state', v_state,
    'is_writable', (v_state <> 'expired_readonly'),
    'is_free_sponsored', coalesce(v_org.is_free_sponsored, false),
    -- Billing dates are only exposed to org admins and platform/global staff.
    'trial_ends_at', CASE WHEN v_is_admin THEN v_trial_ends ELSE NULL END,
    'paid_until', CASE WHEN v_is_admin THEN v_org.subscription_expires_at ELSE NULL END,
    'grace_ends_at', CASE WHEN v_is_admin THEN v_effective_grace_end ELSE NULL END,
    'days_remaining', CASE WHEN v_is_admin THEN v_days_remaining ELSE NULL END,
    'show_banner', (
      v_is_admin
      AND (v_state IN ('grace', 'expired_readonly')
           OR (v_state = 'trial' AND v_days_remaining IS NOT NULL AND v_days_remaining <= 14))
    ),
    'is_org_admin', v_is_admin,
    'organization_id', v_org.id
  );
END
$fn$;

REVOKE ALL ON FUNCTION public.get_org_billing_entitlement(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_org_billing_entitlement(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- org_is_billing_writable
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.org_is_billing_writable(p_org_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_state text;
BEGIN
  IF p_org_id IS NULL THEN RETURN true; END IF;
  v_state := public.get_org_billing_entitlement(p_org_id) ->> 'billing_state';
  RETURN coalesce(v_state, 'active') <> 'expired_readonly';
END
$fn$;

REVOKE ALL ON FUNCTION public.org_is_billing_writable(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.org_is_billing_writable(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_manage_org_billing
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_manage_org_billing(
  p_org_id uuid,
  p_action text,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_org public.organizations%ROWTYPE;
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_action text := lower(trim(coalesce(p_action, '')));
  v_rate numeric := 18.0000;
  v_amount_zar numeric;
  v_amount_usd numeric;
  v_currency text;
  v_method text;
  v_period_months integer;
  v_months integer;
  v_days integer;
  v_raw text;
  v_new_free boolean;
  v_expires_at timestamptz;
  v_result jsonb := '{}'::jsonb;
BEGIN
  IF NOT (public.is_platform_staff() OR public.is_global_app_staff()) THEN
    RAISE EXCEPTION 'insufficient_privilege: admin_manage_org_billing requires platform/global staff'
      USING ERRCODE = '42501';
  END IF;

  IF p_org_id IS NULL THEN
    RAISE EXCEPTION 'organization_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT coalesce(c.usd_exchange_rate, 18.0000) INTO v_rate
    FROM public.platform_billing_catalog c WHERE c.id = 'default';
  IF v_rate IS NULL OR v_rate <= 0 THEN v_rate := 18.0000; END IF;

  IF v_action = 'toggle_free' THEN
    v_new_free := coalesce((v_payload ->> 'is_free_sponsored')::boolean, true);
    UPDATE public.organizations SET
      is_free_sponsored = v_new_free,
      -- Explicit ""/null clears the note; absent key preserves it.
      sponsored_note = CASE WHEN v_payload ? 'sponsored_note'
                            THEN nullif(v_payload ->> 'sponsored_note', '')
                            ELSE sponsored_note END,
      -- Toggling ON without an end date clears any stale sponsored_until so
      -- an expired date can never silently block sponsorship.
      sponsored_until = CASE WHEN v_payload ? 'sponsored_until'
                             THEN nullif(v_payload ->> 'sponsored_until', '')::timestamptz
                             WHEN v_new_free THEN NULL
                             ELSE sponsored_until END
     WHERE id = p_org_id;

  ELSIF v_action = 'extend_trial' THEN
    v_raw := v_payload ->> 'months';
    IF v_raw IS NOT NULL AND v_raw !~ '^-?\d+$' THEN
      RAISE EXCEPTION 'invalid months' USING ERRCODE = '22023';
    END IF;
    v_months := coalesce(nullif(v_raw, '')::integer, 0);
    v_raw := v_payload ->> 'days';
    IF v_raw IS NOT NULL AND v_raw !~ '^-?\d+$' THEN
      RAISE EXCEPTION 'invalid days' USING ERRCODE = '22023';
    END IF;
    v_days := coalesce(nullif(v_raw, '')::integer, 0);
    IF v_months < 0 OR v_months > 60 THEN
      RAISE EXCEPTION 'months must be between 0 and 60' USING ERRCODE = '22023';
    END IF;
    IF v_days < 0 OR v_days > 1825 THEN
      RAISE EXCEPTION 'days must be between 0 and 1825' USING ERRCODE = '22023';
    END IF;
    IF v_months = 0 AND v_days = 0 THEN
      RAISE EXCEPTION 'extend_trial requires months or days greater than 0' USING ERRCODE = '22023';
    END IF;
    UPDATE public.organizations SET
      trial_started_at = coalesce(trial_started_at, now()),
      trial_ends_at = GREATEST(now(), coalesce(trial_ends_at, now()))
        + make_interval(months => v_months, days => v_days),
      grace_ends_at = NULL
     WHERE id = p_org_id;

  ELSIF v_action = 'set_fee_override' THEN
    v_currency := upper(coalesce(nullif(v_payload ->> 'billing_currency', ''), v_org.billing_currency, 'ZAR'));
    IF v_currency NOT IN ('ZAR', 'USD') THEN
      RAISE EXCEPTION 'invalid billing_currency' USING ERRCODE = '22023';
    END IF;
    -- Provided (non-null) overrides must be clean non-negative integers;
    -- an explicit null/"" clears the override back to the band rate.
    IF v_payload ? 'annual_fee_zar' AND nullif(v_payload ->> 'annual_fee_zar', '') IS NOT NULL THEN
      IF (v_payload ->> 'annual_fee_zar') !~ '^-?\d+$' OR (v_payload ->> 'annual_fee_zar')::integer < 0 THEN
        RAISE EXCEPTION 'annual_fee_zar must be a non-negative integer' USING ERRCODE = '22023';
      END IF;
    END IF;
    IF v_payload ? 'annual_fee_usd' AND nullif(v_payload ->> 'annual_fee_usd', '') IS NOT NULL THEN
      IF (v_payload ->> 'annual_fee_usd') !~ '^-?\d+$' OR (v_payload ->> 'annual_fee_usd')::integer < 0 THEN
        RAISE EXCEPTION 'annual_fee_usd must be a non-negative integer' USING ERRCODE = '22023';
      END IF;
    END IF;
    UPDATE public.organizations SET
      annual_fee_zar = CASE WHEN v_payload ? 'annual_fee_zar'
                            THEN nullif(v_payload ->> 'annual_fee_zar', '')::integer
                            ELSE annual_fee_zar END,
      annual_fee_usd = CASE WHEN v_payload ? 'annual_fee_usd'
                            THEN nullif(v_payload ->> 'annual_fee_usd', '')::integer
                            ELSE annual_fee_usd END,
      billing_currency = v_currency
     WHERE id = p_org_id;

  ELSIF v_action = 'record_payment' THEN
    v_method := lower(coalesce(nullif(v_payload ->> 'payment_method', ''), 'eft'));
    IF v_method NOT IN ('eft', 'cash', 'paypal') THEN
      RAISE EXCEPTION 'invalid payment_method' USING ERRCODE = '22023';
    END IF;
    v_currency := upper(coalesce(
      nullif(v_payload ->> 'currency', ''),
      CASE WHEN v_method = 'paypal' THEN 'USD' END,
      v_org.billing_currency, 'ZAR'));
    IF v_currency NOT IN ('ZAR', 'USD') THEN
      RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023';
    END IF;
    IF nullif(v_payload ->> 'amount_zar', '') IS NOT NULL
       AND (v_payload ->> 'amount_zar') !~ '^-?\d+(\.\d+)?$' THEN
      RAISE EXCEPTION 'invalid amount_zar' USING ERRCODE = '22023';
    END IF;
    IF nullif(v_payload ->> 'amount_usd', '') IS NOT NULL
       AND (v_payload ->> 'amount_usd') !~ '^-?\d+(\.\d+)?$' THEN
      RAISE EXCEPTION 'invalid amount_usd' USING ERRCODE = '22023';
    END IF;
    v_amount_zar := nullif(v_payload ->> 'amount_zar', '')::numeric;
    v_amount_usd := nullif(v_payload ->> 'amount_usd', '')::numeric;
    IF v_amount_usd IS NULL AND v_amount_zar IS NOT NULL THEN
      v_amount_usd := round(v_amount_zar / v_rate, 2);
    END IF;
    IF v_amount_zar IS NULL AND v_amount_usd IS NOT NULL THEN
      v_amount_zar := round(v_amount_usd * v_rate);
    END IF;
    IF v_amount_zar IS NULL AND v_amount_usd IS NULL THEN
      v_amount_zar := coalesce(v_org.annual_fee_zar, 0)::numeric;
      v_amount_usd := round(v_amount_zar / v_rate, 2);
    END IF;
    IF v_amount_zar IS NULL OR v_amount_zar <= 0 THEN
      RAISE EXCEPTION 'amount_zar must be greater than 0' USING ERRCODE = '22023';
    END IF;
    IF (v_currency = 'USD' OR nullif(v_payload ->> 'amount_usd', '') IS NOT NULL)
       AND (v_amount_usd IS NULL OR v_amount_usd <= 0) THEN
      RAISE EXCEPTION 'amount_usd must be greater than 0' USING ERRCODE = '22023';
    END IF;
    v_raw := v_payload ->> 'period_months';
    IF v_raw IS NOT NULL AND nullif(v_raw, '') IS NOT NULL AND v_raw !~ '^-?\d+$' THEN
      RAISE EXCEPTION 'invalid period_months' USING ERRCODE = '22023';
    END IF;
    v_period_months := coalesce(nullif(v_raw, '')::integer, 12);
    IF v_period_months < 1 OR v_period_months > 60 THEN
      RAISE EXCEPTION 'period_months must be between 1 and 60' USING ERRCODE = '22023';
    END IF;
    v_expires_at := now() + make_interval(months => v_period_months);

    INSERT INTO public.subscriptions (
      organization_id, tier, amount_zar, amount_usd, currency,
      payment_status, payment_method, invoice_number, invoice_url,
      notes, started_at, expires_at
    ) VALUES (
      p_org_id,
      coalesce(nullif(v_payload ->> 'tier', ''), v_org.subscription_tier, 'standard'),
      v_amount_zar::integer, v_amount_usd, v_currency,
      'paid', v_method,
      nullif(v_payload ->> 'invoice_number', ''),
      nullif(v_payload ->> 'invoice_url', ''),
      nullif(v_payload ->> 'notes', ''),
      now(), v_expires_at
    );

    UPDATE public.organizations SET
      annual_fee_status = 'paid',
      subscription_expires_at = v_expires_at,
      grace_ends_at = NULL
     WHERE id = p_org_id;

    v_result := jsonb_build_object(
      'amount_zar', v_amount_zar, 'amount_usd', v_amount_usd,
      'currency', v_currency, 'payment_method', v_method,
      'invoice_number', nullif(v_payload ->> 'invoice_number', ''),
      'subscription_expires_at', v_expires_at,
      'period_months', v_period_months
    );

  ELSIF v_action = 'log_invoice' THEN
    v_result := jsonb_build_object(
      'invoice_number', nullif(v_payload ->> 'invoice_number', ''),
      'currency', upper(coalesce(nullif(v_payload ->> 'currency', ''), 'ZAR')),
      'amount_zar', nullif(v_payload ->> 'amount_zar', '')::numeric,
      'amount_usd', nullif(v_payload ->> 'amount_usd', '')::numeric
    );

  ELSE
    RAISE EXCEPTION 'unknown billing action: %', v_action USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.billing_audit_log (organization_id, actor_user_id, action, details)
  VALUES (p_org_id, auth.uid(), v_action, v_payload || v_result);

  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id;

  RETURN jsonb_build_object(
    'ok', true,
    'action', v_action,
    'organization_id', p_org_id,
    'is_free_sponsored', v_org.is_free_sponsored,
    'trial_ends_at', v_org.trial_ends_at,
    'annual_fee_status', v_org.annual_fee_status,
    'subscription_expires_at', v_org.subscription_expires_at,
    'annual_fee_zar', v_org.annual_fee_zar,
    'annual_fee_usd', v_org.annual_fee_usd,
    'billing_currency', v_org.billing_currency,
    'entitlement', public.get_org_billing_entitlement(p_org_id)
  ) || v_result;
END
$fn$;

REVOKE ALL ON FUNCTION public.admin_manage_org_billing(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_manage_org_billing(uuid, text, jsonb) TO authenticated, service_role;

-- Trial defaults trigger as SECURITY DEFINER + explicit tier validation in
-- admin_manage_org_billing (record_payment).
-- Additive and idempotent; supersedes the same function definitions in
-- 20261213200000_trial_and_subscription_modes.sql (which is left untouched).
--
-- organizations_trial_defaults() was SECURITY INVOKER, but
-- platform_billing_catalog SELECT is staff-only via RLS, so a non-staff org
-- insert saw no catalog row and always fell back to 6 trial months. As
-- SECURITY DEFINER (owned by postgres) the catalog read bypasses the
-- caller's RLS visibility and picks up the configured trial_months.
-- Trigger functions do not need EXECUTE grants for callers, so EXECUTE stays
-- revoked from PUBLIC/anon.

DO $pre$
BEGIN
  IF to_regclass('public.organizations') IS NULL
     OR to_regclass('public.platform_billing_catalog') IS NULL
     OR to_regprocedure('public.organizations_trial_defaults()') IS NULL
     OR to_regprocedure('public.admin_manage_org_billing(uuid, text, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'trial_defaults_secdef_and_tier_validation: prerequisite tables/functions missing';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- organizations_trial_defaults: now SECURITY DEFINER (body unchanged)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.organizations_trial_defaults()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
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

-- ---------------------------------------------------------------------------
-- admin_manage_org_billing: explicit tier validation on record_payment
-- (body otherwise identical to 20261213200000; same signature, guards,
-- search_path and grants)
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
  v_tier text;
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

    v_tier := lower(coalesce(
      nullif(v_payload ->> 'tier', ''), v_org.subscription_tier, 'standard'));
    IF v_tier NOT IN ('beta', 'standard', 'premium') THEN
      RAISE EXCEPTION 'invalid tier: % (expected beta, standard or premium)', v_tier
        USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.subscriptions (
      organization_id, tier, amount_zar, amount_usd, currency,
      payment_status, payment_method, invoice_number, invoice_url,
      notes, started_at, expires_at
    ) VALUES (
      p_org_id,
      v_tier,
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

import { parsePatrolTime } from "./watchTime.js";

/** Fallback defaults when the admin catalog has not been loaded yet. */
export const TRIAL_MONTHS = 6;
export const GRACE_DAYS = 14;
export const USD_EXCHANGE_RATE = 18;
export const SMALL_ORG_USER_LIMIT = 10;
export const ANNUAL_FEE_UNDER_LIMIT_ZAR = 2500;
export const ANNUAL_FEE_AT_OR_ABOVE_LIMIT_ZAR = 3500;
export const SECURITY_ANNUAL_FEE_UNDER_LIMIT_ZAR = 15000;
export const SECURITY_ANNUAL_FEE_AT_OR_ABOVE_LIMIT_ZAR = 25000;

export const DEFAULT_NW_FEE_BANDS = [
  { label: "Small", max_patrollers: 5, zar: 2500, usd: 140 },
  { label: "Medium", max_patrollers: 20, zar: 3500, usd: 195 },
  { label: "Large", max_patrollers: null, zar: 5000, usd: 280 },
];
export const DEFAULT_SECURITY_FEE_BANDS = [
  { label: "Small", max_patrollers: 9, zar: 15000, usd: 835 },
  { label: "Medium", max_patrollers: 30, zar: 25000, usd: 1390 },
  { label: "Large", max_patrollers: null, zar: 40000, usd: 2220 },
];
export const DEFAULT_ISSUER_DETAILS = {
  issuer_name: "Watchman / Africuz Creative Hub",
  email: "billing@africuz.co.za",
  bank_name: "",
  account_holder: "",
  account_number: "",
  branch_code: "",
  swift_code: "",
  paypal_email: "",
  footer_note: "Thank you for supporting community safety.",
};

export const DEFAULT_BILLING_CATALOG = {
  nw_under_limit_zar: ANNUAL_FEE_UNDER_LIMIT_ZAR,
  nw_at_or_above_limit_zar: ANNUAL_FEE_AT_OR_ABOVE_LIMIT_ZAR,
  security_under_limit_zar: SECURITY_ANNUAL_FEE_UNDER_LIMIT_ZAR,
  security_at_or_above_limit_zar: SECURITY_ANNUAL_FEE_AT_OR_ABOVE_LIMIT_ZAR,
  small_org_user_limit: SMALL_ORG_USER_LIMIT,
  trial_months: TRIAL_MONTHS,
  grace_days: GRACE_DAYS,
  usd_exchange_rate: USD_EXCHANGE_RATE,
  nw_fee_bands: DEFAULT_NW_FEE_BANDS,
  security_fee_bands: DEFAULT_SECURITY_FEE_BANDS,
  issuer_details: DEFAULT_ISSUER_DETAILS,
};

export function isSecurityCompanyType(orgType) {
  return String(orgType || "").toLowerCase() === "security_company";
}

export function feeUserNoun(orgType, count = 0) {
  const n = Number(count) || 0;
  if (isSecurityCompanyType(orgType)) return n === 1 ? "operator" : "operators";
  return n === 1 ? "patroller" : "patrollers";
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n);
}
function positiveNumber(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}

export function normalizeFeeBands(raw, fallback) {
  if (!Array.isArray(raw) || raw.length === 0) return fallback.map((b) => ({ ...b }));
  const bands = raw.map((b, i) => ({
    label: String(b?.label || `Band ${i + 1}`),
    max_patrollers: b?.max_patrollers == null || b?.max_patrollers === "" ? null : positiveInt(b.max_patrollers, null),
    zar: positiveInt(b?.zar, 0),
    usd: positiveInt(b?.usd, 0),
  }));
  return bands.length ? bands : fallback.map((b) => ({ ...b }));
}

export function normalizeIssuerDetails(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULT_ISSUER_DETAILS };
  for (const k of Object.keys(DEFAULT_ISSUER_DETAILS)) {
    if (src[k] != null) out[k] = String(src[k]);
  }
  return out;
}

export function normalizeBillingCatalog(row) {
  const src = row && typeof row === "object" ? row : {};
  return {
    nw_under_limit_zar: positiveInt(src.nw_under_limit_zar, ANNUAL_FEE_UNDER_LIMIT_ZAR),
    nw_at_or_above_limit_zar: positiveInt(src.nw_at_or_above_limit_zar, ANNUAL_FEE_AT_OR_ABOVE_LIMIT_ZAR),
    security_under_limit_zar: positiveInt(src.security_under_limit_zar, SECURITY_ANNUAL_FEE_UNDER_LIMIT_ZAR),
    security_at_or_above_limit_zar: positiveInt(src.security_at_or_above_limit_zar, SECURITY_ANNUAL_FEE_AT_OR_ABOVE_LIMIT_ZAR),
    small_org_user_limit: Math.max(1, positiveInt(src.small_org_user_limit, SMALL_ORG_USER_LIMIT)),
    trial_months: positiveInt(src.trial_months, TRIAL_MONTHS),
    grace_days: positiveInt(src.grace_days, GRACE_DAYS),
    usd_exchange_rate: positiveNumber(src.usd_exchange_rate, USD_EXCHANGE_RATE),
    nw_fee_bands: normalizeFeeBands(src.nw_fee_bands, DEFAULT_NW_FEE_BANDS),
    security_fee_bands: normalizeFeeBands(src.security_fee_bands, DEFAULT_SECURITY_FEE_BANDS),
    issuer_details: normalizeIssuerDetails(src.issuer_details),
  };
}

export function parseListPriceZar(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}
export const parseListPriceUsd = parseListPriceZar;

export async function loadBillingCatalog() {
  try {
    // Lazy import keeps this pure-logic module unit-testable under node --test.
    const { supabase } = await import("../supabase/client");
    const { data, error } = await supabase
      .from("platform_billing_catalog")
      .select("*")
      .eq("id", "default")
      .maybeSingle();
    if (error) {
      console.warn("Billing catalog:", error.message);
      return { ...DEFAULT_BILLING_CATALOG };
    }
    return normalizeBillingCatalog(data || DEFAULT_BILLING_CATALOG);
  } catch {
    return { ...DEFAULT_BILLING_CATALOG };
  }
}

export function feeBandsFor(orgType, catalog = DEFAULT_BILLING_CATALOG) {
  const rates = normalizeBillingCatalog(catalog);
  return isSecurityCompanyType(orgType) ? rates.security_fee_bands : rates.nw_fee_bands;
}

export function bandForPatrollerCount(count, orgType = "nw_group", catalog = DEFAULT_BILLING_CATALOG) {
  const n = Math.max(0, Number(count) || 0);
  const bands = feeBandsFor(orgType, catalog);
  return bands.find((b) => b.max_patrollers == null || n <= b.max_patrollers) || bands[bands.length - 1] || null;
}

export function convertUsdToZar(usd, catalog = DEFAULT_BILLING_CATALOG) {
  const rate = positiveNumber(normalizeBillingCatalog(catalog).usd_exchange_rate, USD_EXCHANGE_RATE);
  const n = Number(usd);
  return Number.isFinite(n) ? Math.round(n * rate) : 0;
}
export function convertZarToUsd(zar, catalog = DEFAULT_BILLING_CATALOG) {
  const rate = positiveNumber(normalizeBillingCatalog(catalog).usd_exchange_rate, USD_EXCHANGE_RATE);
  const n = Number(zar);
  return Number.isFinite(n) ? Math.round(n / rate) : 0;
}

export function suggestedAnnualFeeZar(memberCount = 0, orgType = "nw_group", catalog = DEFAULT_BILLING_CATALOG, customFeeZar = null) {
  const custom = parseListPriceZar(customFeeZar);
  if (custom != null) return custom;
  const band = bandForPatrollerCount(memberCount, orgType, catalog);
  // Prefer legacy under/over fields only when bands were not supplied in catalog:
  // bandForPatrollerCount already falls back to default bands, whose ZAR values
  // match the legacy defaults; a catalog with custom legacy fields but no bands
  // is normalised with default bands, so keep band ZAR as the single source.
  return band ? band.zar : 0;
}

export function suggestedAnnualFeeUsd(memberCount = 0, orgType = "nw_group", catalog = DEFAULT_BILLING_CATALOG, customFeeUsd = null, customFeeZar = null) {
  const customUsd = parseListPriceUsd(customFeeUsd);
  if (customUsd != null) return customUsd;
  const customZar = parseListPriceZar(customFeeZar);
  if (customZar != null) return convertZarToUsd(customZar, catalog);
  const band = bandForPatrollerCount(memberCount, orgType, catalog);
  if (band && band.usd > 0) return band.usd;
  return convertZarToUsd(suggestedAnnualFeeZar(memberCount, orgType, catalog), catalog);
}

/** Effective fee for an org-like object in its billing currency. */
export function effectiveAnnualFee(org = {}, memberCount = 0, catalog = DEFAULT_BILLING_CATALOG) {
  const rates = normalizeBillingCatalog(catalog);
  const currency = String(org.billing_currency || org.billingCurrency || "ZAR").toUpperCase() === "USD" ? "USD" : "ZAR";
  const customZar = parseListPriceZar(org.annual_fee_zar ?? org.customAnnualFeeZar);
  const customUsd = parseListPriceUsd(org.annual_fee_usd ?? org.customAnnualFeeUsd);
  const isCustom = customZar != null || customUsd != null;
  const band = bandForPatrollerCount(memberCount, org.type, rates);
  // USD-only override: derive ZAR from the USD price instead of the band ZAR.
  const zar = customZar != null ? customZar
    : customUsd != null ? convertUsdToZar(customUsd, rates)
    : band ? band.zar : 0;
  const usd = customUsd != null ? customUsd : band && band.usd > 0 && customZar == null ? band.usd : convertZarToUsd(zar, rates);
  return {
    currency,
    amount: currency === "USD" ? usd : zar,
    zar,
    usd,
    band,
    bandLabel: band?.label || null,
    isCustom,
  };
}

export function formatMoney(amount, currency = "ZAR") {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  if (String(currency).toUpperCase() === "USD") {
    return `$${Math.round(safe).toLocaleString("en-US")}`;
  }
  return `R ${Math.round(safe).toLocaleString("en-US")}`;
}
export const formatZar = (amount) => formatMoney(amount, "ZAR");
export const formatUsd = (amount) => formatMoney(amount, "USD");

export function annualFeeScheduleCopy(orgType = "nw_group", catalog = DEFAULT_BILLING_CATALOG) {
  const rates = normalizeBillingCatalog(catalog);
  const bands = feeBandsFor(orgType, rates);
  const label = isSecurityCompanyType(orgType) ? "Security companies" : "Neighbourhood watches";
  const parts = bands.map((b, i) => {
    let upto;
    if (b.max_patrollers == null) {
      const prev = bands[i - 1];
      const from = prev && prev.max_patrollers != null ? prev.max_patrollers + 1 : rates.small_org_user_limit;
      upto = `${b.label} (${from}+)`;
    } else {
      upto = `${b.label} (up to ${b.max_patrollers})`;
    }
    return `${upto} ${formatZar(b.zar)}/year`;
  });
  return `${label}: ${rates.trial_months} months free, then ${rates.grace_days}-day grace, then ${parts.join(", ")}. Residents are always free.`;
}

export function getTrialEndsAt(createdAt, trialMonths = TRIAL_MONTHS) {
  if (createdAt == null || createdAt === "") return null;
  const start = createdAt instanceof Date ? createdAt : parsePatrolTime(createdAt) || new Date(createdAt);
  if (!start || Number.isNaN(start.getTime())) return null;
  const months = Math.max(0, Number(trialMonths) || TRIAL_MONTHS);
  const end = new Date(start.getTime());
  end.setMonth(end.getMonth() + months);
  return end;
}

export function daysUntil(date, now = new Date()) {
  if (!date) return 0;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return 0;
  return Math.max(0, Math.ceil((d.getTime() - now.getTime()) / 86400000));
}

function toDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : parsePatrolTime(value) || new Date(value);
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/**
 * Rich display state from stored dates, mirroring the SQL entitlement RPC.
 * Safe fallback: no usable dates + pending => trial (writable), never locked out.
 */
export function computeBillingState(org = {}, catalog = DEFAULT_BILLING_CATALOG, now = new Date()) {
  const rates = normalizeBillingCatalog(catalog);
  const pick = (...keys) => {
    for (const k of keys) if (org[k] != null) return org[k];
    return null;
  };
  const isFree = Boolean(pick("is_free_sponsored", "isFreeSponsored"));
  const sponsoredUntil = toDate(pick("sponsored_until", "sponsoredUntil"));
  const trialEndsAt = toDate(pick("trial_ends_at", "trialEndsAt")) || getTrialEndsAt(pick("created_at", "createdAt"), rates.trial_months);
  const paidUntil = toDate(pick("subscription_expires_at", "subscriptionExpiresAt", "paid_until", "paidUntil"));
  const graceEndsAtStored = toDate(pick("grace_ends_at", "graceEndsAt"));
  const status = String(pick("annual_fee_status", "annualFeeStatus") || "pending").toLowerCase();

  const expiries = [paidUntil, trialEndsAt].filter(Boolean);
  const effectiveExpiry = expiries.length ? new Date(Math.max(...expiries.map((d) => d.getTime()))) : null;
  const graceEndsAt = graceEndsAtStored || (effectiveExpiry ? new Date(effectiveExpiry.getTime() + rates.grace_days * 86400000) : null);

  let billingState;
  if (isFree && (!sponsoredUntil || sponsoredUntil > now)) billingState = "sponsored";
  else if ((status === "paid" || status === "waived") && (!paidUntil || paidUntil > now)) billingState = "active";
  else if (trialEndsAt && trialEndsAt > now) billingState = "trial";
  else if (effectiveExpiry && effectiveExpiry <= now && graceEndsAt && now <= graceEndsAt) billingState = "grace";
  else if (!effectiveExpiry && status !== "overdue") billingState = "trial"; // safe fallback
  else billingState = "expired_readonly";

  const daysRemaining =
    billingState === "sponsored" ? (sponsoredUntil ? daysUntil(sponsoredUntil, now) : null)
    : billingState === "active" ? (paidUntil ? daysUntil(paidUntil, now) : null)
    : billingState === "trial" ? daysUntil(trialEndsAt, now)
    : billingState === "grace" ? daysUntil(graceEndsAt, now)
    : 0;

  return {
    billing_state: billingState,
    billingState,
    is_writable: billingState !== "expired_readonly",
    isWritable: billingState !== "expired_readonly",
    is_free_sponsored: isFree,
    trial_ends_at: trialEndsAt,
    paid_until: paidUntil,
    grace_ends_at: graceEndsAt,
    days_remaining: daysRemaining,
    daysRemaining,
  };
}

export function getOrganizationSubscriptionView({
  createdAt,
  annualFeeStatus,
  memberCount = 0,
  orgType = "nw_group",
  catalog = DEFAULT_BILLING_CATALOG,
  customAnnualFeeZar = null,
  customAnnualFeeUsd = null,
  billingCurrency = "ZAR",
  isFreeSponsored = false,
  sponsoredUntil = null,
  trialEndsAt = null,
  subscriptionExpiresAt = null,
  graceEndsAt = null,
  now = new Date(),
} = {}) {
  const rates = normalizeBillingCatalog(catalog);
  const fee = effectiveAnnualFee(
    { type: orgType, annual_fee_zar: customAnnualFeeZar, annual_fee_usd: customAnnualFeeUsd, billing_currency: billingCurrency },
    memberCount,
    rates
  );
  const state = computeBillingState(
    {
      created_at: createdAt,
      annual_fee_status: annualFeeStatus,
      is_free_sponsored: isFreeSponsored,
      sponsored_until: sponsoredUntil,
      trial_ends_at: trialEndsAt,
      subscription_expires_at: subscriptionExpiresAt,
      grace_ends_at: graceEndsAt,
    },
    rates,
    now
  );
  const userLabel = `${memberCount} ${feeUserNoun(orgType, memberCount)}`;
  const priceLabel = `${formatMoney(fee.amount, fee.currency)}/year${fee.isCustom ? " (set price)" : ""}`;
  const d = state.days_remaining;
  const badges = {
    sponsored: { badge: "Free / Sponsored", detail: `Sponsored — no fee. List price ${priceLabel} · ${userLabel}. Residents always free.` },
    active: { badge: "Active · Paid", detail: `${priceLabel} · ${userLabel}.` },
    trial: { badge: "Trial", detail: `${d ?? 0} day${d === 1 ? "" : "s"} free left, then ${priceLabel} · ${userLabel}.` },
    grace: { badge: "Grace", detail: `Grace period — ${d ?? 0} day${d === 1 ? "" : "s"} left to renew. ${priceLabel} · ${userLabel}.` },
    expired_readonly: { badge: "Read-Only", detail: `${priceLabel} now due · ${userLabel}. Renew to restore editing. SOS and resident access stay active.` },
  };
  const copy = badges[state.billing_state] || badges.trial;
  return {
    key: state.billing_state,
    billingState: state.billing_state,
    billing_state: state.billing_state,
    badge: copy.badge,
    detail: copy.detail,
    amountZar: fee.zar,
    amountUsd: fee.usd,
    amount: fee.amount,
    currency: fee.currency,
    bandLabel: fee.bandLabel,
    isCustom: fee.isCustom,
    inTrial: state.billing_state === "trial",
    trialDaysLeft: state.billing_state === "trial" ? d : undefined,
    daysRemaining: d,
    isWritable: state.is_writable,
    trialEndsAt: state.trial_ends_at,
    graceEndsAt: state.grace_ends_at,
    paidUntil: state.paid_until,
  };
}

function memberRoleOf(row) {
  return String(row?.member_role || row?.role || "").toLowerCase();
}

/** Patrollers/staff only — residents are ALWAYS FREE and never counted. */
export function isBillableMember(row) {
  return memberRoleOf(row) !== "resident";
}
export function isResidentMember(row) {
  return memberRoleOf(row) === "resident";
}

export function countBillableMembersByOrg(rows = [], globalUserIds = new Set()) {
  return rows.reduce((acc, row) => {
    if (!row?.organization_id || !isBillableMember(row)) return acc;
    if (row.user_id && globalUserIds.has(row.user_id)) return acc;
    acc[row.organization_id] = (acc[row.organization_id] || 0) + 1;
    return acc;
  }, {});
}
export function countResidentMembersByOrg(rows = [], globalUserIds = new Set()) {
  return rows.reduce((acc, row) => {
    if (!row?.organization_id || !isResidentMember(row)) return acc;
    if (row.user_id && globalUserIds.has(row.user_id)) return acc;
    acc[row.organization_id] = (acc[row.organization_id] || 0) + 1;
    return acc;
  }, {});
}

export function countLocalMembersByOrg(rows = [], globalUserIds = new Set()) {
  return countBillableMembersByOrg(rows, globalUserIds);
}

export function invoiceNumberFor(date = new Date(), sequence = null) {
  const d = date instanceof Date ? date : new Date(date);
  const base = Number.isNaN(d.getTime()) ? new Date() : d;
  const year = base.getFullYear();
  if (sequence != null) {
    const seq = Math.max(0, Math.round(Number(sequence) || 0));
    return `WM-${year}-${String(seq).padStart(3, "0")}`;
  }
  // Default: date + time suffix so same-day invoices never collide.
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${pad(base.getMonth() + 1)}${pad(base.getDate())}-${pad(base.getHours())}${pad(base.getMinutes())}${pad(base.getSeconds())}`;
  return `WM-${year}-${stamp}`;
}

export function subscriptionBadgeClass(key) {
  if (key === "paid" || key === "waived" || key === "active" || key === "sponsored") {
    return "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200";
  }
  if (key === "trial") {
    return "bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200";
  }
  if (key === "overdue" || key === "due" || key === "grace") {
    return "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200";
  }
  if (key === "expired_readonly") {
    return "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200";
  }
  return "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200";
}

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_BILLING_CATALOG,
  bandForPatrollerCount,
  computeBillingState,
  countBillableMembersByOrg,
  countLocalMembersByOrg,
  countResidentMembersByOrg,
  effectiveAnnualFee,
  formatMoney,
  getOrganizationSubscriptionView,
  invoiceNumberFor,
  normalizeBillingCatalog,
  suggestedAnnualFeeUsd,
  suggestedAnnualFeeZar,
} from "../organizationBilling.js";

const NOW = new Date("2026-12-13T12:00:00Z");
const inDays = (n) => new Date(NOW.getTime() + n * 86400000).toISOString();
const agoDays = (n) => new Date(NOW.getTime() - n * 86400000).toISOString();

test("catalog defaults: 6-month trial, 14-day grace, bands, issuer", () => {
  const c = normalizeBillingCatalog(null);
  assert.equal(c.trial_months, 6);
  assert.equal(c.grace_days, 14);
  assert.equal(c.usd_exchange_rate, 18);
  assert.equal(c.nw_fee_bands.length, 3);
  assert.equal(c.security_fee_bands.length, 3);
  assert.equal(c.issuer_details.issuer_name, "Watchman / Africuz Creative Hub");
});

test("NW bands match patroller counts (residents excluded by counters)", () => {
  assert.equal(suggestedAnnualFeeZar(0, "nw_group", DEFAULT_BILLING_CATALOG), 2500);
  assert.equal(suggestedAnnualFeeZar(5, "nw_group", DEFAULT_BILLING_CATALOG), 2500);
  assert.equal(suggestedAnnualFeeZar(6, "nw_group", DEFAULT_BILLING_CATALOG), 3500);
  assert.equal(suggestedAnnualFeeZar(20, "nw_group", DEFAULT_BILLING_CATALOG), 3500);
  assert.equal(suggestedAnnualFeeZar(21, "nw_group", DEFAULT_BILLING_CATALOG), 5000);
  assert.equal(bandForPatrollerCount(21, "nw_group").label, "Large");
});

test("security bands use separate cutoffs", () => {
  assert.equal(suggestedAnnualFeeZar(9, "security_company"), 15000);
  assert.equal(suggestedAnnualFeeZar(10, "security_company"), 25000);
  assert.equal(suggestedAnnualFeeZar(31, "security_company"), 40000);
});

test("USD suggestions and conversion via exchange rate", () => {
  assert.equal(suggestedAnnualFeeUsd(3, "nw_group"), 140);
  assert.equal(suggestedAnnualFeeUsd(0, "nw_group", DEFAULT_BILLING_CATALOG, null, 3600), 200);
  assert.equal(suggestedAnnualFeeUsd(0, "nw_group", DEFAULT_BILLING_CATALOG, 99), 99);
});

test("custom fee overrides win in both currencies", () => {
  assert.equal(suggestedAnnualFeeZar(50, "nw_group", DEFAULT_BILLING_CATALOG, 1800), 1800);
  const fee = effectiveAnnualFee({ type: "nw_group", annual_fee_usd: 100, billing_currency: "USD" }, 50);
  assert.equal(fee.isCustom, true);
  assert.equal(fee.amount, 100);
  assert.equal(fee.currency, "USD");
  assert.equal(fee.zar, 1800); // derived from USD override (100 × R18), not band ZAR
  const zarFee = effectiveAnnualFee({ type: "nw_group", billing_currency: "ZAR" }, 3);
  assert.equal(zarFee.amount, 2500);
  assert.equal(zarFee.usd, 140);
});

test("money formatting is clean R / $", () => {
  assert.equal(formatMoney(2500, "ZAR"), "R 2,500");
  assert.equal(formatMoney(140, "USD"), "$140");
  assert.equal(formatMoney(undefined, "ZAR"), "R 0");
});

test("billable counter excludes residents, resident counter counts them", () => {
  const rows = [
    { organization_id: "o1", user_id: "u1", member_role: "patroller" },
    { organization_id: "o1", user_id: "u2", member_role: "resident" },
    { organization_id: "o1", user_id: "u3", member_role: "nw_admin" },
    { organization_id: "o1", user_id: "u4", role: "resident" },
    { organization_id: "o1", user_id: "global1", member_role: "patroller" },
  ];
  const globals = new Set(["global1"]);
  assert.equal(countBillableMembersByOrg(rows, globals).o1, 2);
  assert.equal(countLocalMembersByOrg(rows, globals).o1, 2);
  assert.equal(countResidentMembersByOrg(rows, globals).o1, 2);
});

test("computeBillingState: sponsored / active / trial / grace / expired", () => {
  assert.equal(computeBillingState({ is_free_sponsored: true }, DEFAULT_BILLING_CATALOG, NOW).billing_state, "sponsored");
  assert.equal(computeBillingState({ is_free_sponsored: true, sponsored_until: agoDays(1), trial_ends_at: inDays(30) }, DEFAULT_BILLING_CATALOG, NOW).billing_state, "trial");
  assert.equal(computeBillingState({ annual_fee_status: "paid", subscription_expires_at: inDays(90) }, DEFAULT_BILLING_CATALOG, NOW).billing_state, "active");
  assert.equal(computeBillingState({ trial_ends_at: inDays(30) }, DEFAULT_BILLING_CATALOG, NOW).billing_state, "trial");
  const grace = computeBillingState({ trial_ends_at: agoDays(3) }, DEFAULT_BILLING_CATALOG, NOW);
  assert.equal(grace.billing_state, "grace");
  assert.ok(grace.days_remaining >= 10 && grace.days_remaining <= 11);
  const expired = computeBillingState({ trial_ends_at: agoDays(40) }, DEFAULT_BILLING_CATALOG, NOW);
  assert.equal(expired.billing_state, "expired_readonly");
  assert.equal(expired.is_writable, false);
  // explicit grace_ends_at overrides computed grace
  assert.equal(computeBillingState({ trial_ends_at: agoDays(3), grace_ends_at: agoDays(1) }, DEFAULT_BILLING_CATALOG, NOW).billing_state, "expired_readonly");
  // safe fallback: no dates, pending => trial/writable (never lock out on missing data)
  const fb = computeBillingState({}, DEFAULT_BILLING_CATALOG, NOW);
  assert.equal(fb.billing_state, "trial");
  assert.equal(fb.is_writable, true);
});

test("subscription view exposes ZAR+USD amounts and writable flag", () => {
  const v = getOrganizationSubscriptionView({
    annualFeeStatus: "pending", memberCount: 3, orgType: "nw_group",
    trialEndsAt: inDays(44), now: NOW,
  });
  assert.equal(v.billingState, "trial");
  assert.equal(v.amountZar, 2500);
  assert.equal(v.amountUsd, 140);
  assert.equal(v.isWritable, true);

  const sponsored = getOrganizationSubscriptionView({ isFreeSponsored: true, memberCount: 3, now: NOW });
  assert.equal(sponsored.key, "sponsored");
  assert.match(sponsored.badge, /Sponsored/);
});

test("invoice numbers are WM-YYYY-NNN (sequenced) or date+time suffixed (default)", () => {
  assert.equal(invoiceNumberFor(new Date("2026-12-13T00:00:00"), 7), "WM-2026-007");
  assert.match(invoiceNumberFor(new Date()), /^WM-\d{4}-\d{4}-\d{6}$/);
  const a = invoiceNumberFor(new Date("2026-12-13T10:00:00"));
  const b = invoiceNumberFor(new Date("2026-12-13T10:00:01"));
  assert.notEqual(a, b);
});

test("USD-only custom override derives ZAR via exchange rate", () => {
  const fee = effectiveAnnualFee({ type: "nw_group", annual_fee_usd: 100, billing_currency: "USD" }, 50);
  assert.equal(fee.zar, 1800); // 100 * R18, not the Large band ZAR
  assert.equal(fee.usd, 100);
});

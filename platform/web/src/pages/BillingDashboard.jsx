import { useCallback, useEffect, useMemo, useState } from "react";
import toast from "../utils/notify";
import { supabase } from "../supabase/client";
import { useAuth } from "../auth/useAuth";
import { canAccessPlatformConsole } from "../auth/platformRoles";
import PageHeader from "../components/layout/PageHeader";
import InvoiceGeneratorModal from "../components/billing/InvoiceGeneratorModal";
import RecordPaymentModal from "../components/billing/RecordPaymentModal";
import FeeBandsSettingsDrawer from "../components/billing/FeeBandsSettingsDrawer";
import AuditLogDrawer from "../components/billing/AuditLogDrawer";
import {
  DEFAULT_BILLING_CATALOG,
  computeBillingState,
  countBillableMembersByOrg,
  countResidentMembersByOrg,
  effectiveAnnualFee,
  feeBandsFor,
  formatMoney,
  loadBillingCatalog,
  normalizeBillingCatalog,
} from "../utils/organizationBilling";
import { fetchAllQueryPages } from "../utils/fetchPagedRows";

const TABS = [
  { key: "nw_group", label: "Neighbourhood Watches", staffNoun: "patrollers" },
  { key: "security_company", label: "Security Companies", staffNoun: "staff / operators" },
];
const FILTERS = [
  { key: "all", label: "All" },
  { key: "trial", label: "Trial" },
  { key: "active", label: "Active" },
  { key: "grace", label: "Grace" },
  { key: "expired_readonly", label: "Read-Only" },
  { key: "sponsored", label: "Free / Sponsored" },
];

function statusPill(state, trialMonths = 6) {
  const d = state.days_remaining;
  switch (state.billing_state) {
    case "sponsored": return { text: "Free / Sponsored", cls: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200" };
    case "active": return { text: "Active · Paid", cls: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200" };
    case "trial": return { text: `${trialMonths}-Mo Trial · ${d ?? "—"}d left`, cls: "bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200" };
    case "grace": return { text: `Grace · ${d ?? "—"}d left`, cls: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200" };
    default: return { text: "Read-Only", cls: "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200" };
  }
}

const inputCls = "mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-white";
const btnCls = "rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700";

export default function BillingDashboard() {
  const { user } = useAuth();
  const allowed = canAccessPlatformConsole(user?.platformRole);
  const [orgs, setOrgs] = useState([]);
  const [billableCounts, setBillableCounts] = useState({});
  const [residentCounts, setResidentCounts] = useState({});
  const [cityById, setCityById] = useState({});
  const [catalog, setCatalog] = useState(DEFAULT_BILLING_CATALOG);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState("nw_group");
  const [currency, setCurrency] = useState("ZAR");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditEntries, setAuditEntries] = useState([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [busyOrgId, setBusyOrgId] = useState(null);
  const [invoiceOrg, setInvoiceOrg] = useState(null);
  const [paymentOrg, setPaymentOrg] = useState(null);
  const [customOrg, setCustomOrg] = useState(null);
  const [extendOrg, setExtendOrg] = useState(null);
  const [noteOrg, setNoteOrg] = useState(null);
  const [savingCatalog, setSavingCatalog] = useState(false);
  // small modal form state
  const [customZar, setCustomZar] = useState("");
  const [customUsd, setCustomUsd] = useState("");
  const [customCurrency, setCustomCurrency] = useState("ZAR");
  const [extendMonths, setExtendMonths] = useState(6);
  const [sponsoredNoteDraft, setSponsoredNoteDraft] = useState("");

  const loadAll = useCallback(async () => {
    if (!allowed) { setLoading(false); return; }
    setLoading(true);
    try {
      const full = "id,name,type,status,created_at,annual_fee_status,subscription_tier,annual_fee_zar,annual_fee_usd,billing_currency,is_free_sponsored,sponsored_note,sponsored_until,trial_started_at,trial_ends_at,grace_ends_at,subscription_expires_at,city_id";
      let orgResult = await supabase.from("organizations").select(full)
        .in("type", ["nw_group", "security_company"]).order("name", { ascending: true });
      if (orgResult.error) {
        orgResult = await supabase.from("organizations")
          .select("id,name,type,status,created_at,annual_fee_status,subscription_tier,annual_fee_zar,subscription_expires_at,city_id")
          .in("type", ["nw_group", "security_company"]).order("name", { ascending: true });
        if (orgResult.error) throw orgResult.error;
      }
      const [memberRows, globalResult, loadedCatalog, cityResult] = await Promise.all([
        fetchAllQueryPages(() =>
          supabase.from("organization_members").select("organization_id,user_id,member_role").eq("status", "active")
        ),
        supabase.from("users").select("id").in("role", ["admin", "technical_support"]),
        loadBillingCatalog(),
        supabase.from("cities").select("id,name,country,country_iso2"),
      ]);
      const globals = new Set((globalResult.data || []).map((r) => r.id));
      setOrgs((orgResult.data || []).filter((o) => o.status !== "suspended"));
      setBillableCounts(countBillableMembersByOrg(memberRows, globals));
      setResidentCounts(countResidentMembersByOrg(memberRows, globals));
      setCatalog(normalizeBillingCatalog(loadedCatalog));
      if (!cityResult.error) {
        setCityById(Object.fromEntries((cityResult.data || []).map((c) => [c.id, c])));
      }
    } catch (err) {
      console.error(err);
      toast.error("Could not load billing data.");
    } finally {
      setLoading(false);
    }
  }, [allowed]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  function enrich(org) {
    const city = org.city_id ? cityById[org.city_id] : null;
    return {
      ...org,
      _patrollerCount: billableCounts[org.id] || 0,
      _residentCount: residentCounts[org.id] || 0,
      _countryIso2: city?.country_iso2 || null,
      _countryName: city?.country || null,
    };
  }

  const rows = useMemo(() => orgs.map((org) => {
    const e = enrich(org);
    return { org: e, fee: effectiveAnnualFee(e, e._patrollerCount, catalog), state: computeBillingState(e, catalog) };
  }), [orgs, billableCounts, residentCounts, cityById, catalog]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabRows = rows.filter((r) => r.org.type === tab);
  const filtered = tabRows.filter((r) => {
    if (filter !== "all" && r.state.billing_state !== filter) return false;
    if (search.trim() && !r.org.name.toLowerCase().includes(search.trim().toLowerCase())) return false;
    return true;
  });

  const kpis = useMemo(() => {
    const c = { total: tabRows.length, trial: 0, active: 0, grace: 0, readonly: 0, sponsored: 0, residents: 0, annual: 0 };
    for (const r of tabRows) {
      c.residents += r.org._residentCount;
      if (!["sponsored", "expired_readonly"].includes(r.state.billing_state)) {
        c.annual += currency === "USD" ? r.fee.usd : r.fee.zar;
      }
      if (r.state.billing_state === "trial") c.trial++;
      else if (r.state.billing_state === "active") c.active++;
      else if (r.state.billing_state === "grace") c.grace++;
      else if (r.state.billing_state === "expired_readonly") c.readonly++;
      else if (r.state.billing_state === "sponsored") c.sponsored++;
    }
    return c;
  }, [tabRows, currency]);

  async function manage(org, action, payload) {
    setBusyOrgId(org.id);
    try {
      const { data, error } = await supabase.rpc("admin_manage_org_billing", {
        p_org_id: org.id, p_action: action, p_payload: payload,
      });
      if (error) throw error;
      toast.success(`${action.replaceAll("_", " ")} saved for ${org.name}.`);
      await loadAll();
      return data;
    } catch (err) {
      console.error(err);
      const msg = err.message || "";
      if (/insufficient_privilege|permission|42501/i.test(msg)) {
        toast.error("You don't have permission to manage billing — platform/global staff only.");
      } else if (msg.includes("admin_manage_org_billing") || /function.*does not exist|schema cache|PGRST202/i.test(msg)) {
        toast.error("Billing RPC unavailable — apply migration 20261213200000_trial_and_subscription_modes.sql first.");
      } else {
        toast.error(msg || "Could not save. Please try again.");
      }
      return null;
    } finally {
      setBusyOrgId(null);
    }
  }

  async function toggleFree(org) {
    const next = !(org.is_free_sponsored === true);
    if (next) {
      setNoteOrg(org);
      setSponsoredNoteDraft(org.sponsored_note || "");
      return;
    }
    await manage(org, "toggle_free", { is_free_sponsored: false });
  }

  async function loadAudit() {
    setAuditOpen(true);
    setAuditLoading(true);
    try {
      const { data, error } = await supabase.from("billing_audit_log")
        .select("*").order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      const names = new Map(orgs.map((o) => [o.id, o.name]));
      setAuditEntries((data || []).map((e) => ({ ...e, organization_name: names.get(e.organization_id) || null })));
    } catch (err) {
      console.error(err);
      setAuditEntries([]);
      toast.error("Audit log unavailable — apply the trial/subscription migration first.");
    } finally {
      setAuditLoading(false);
    }
  }

  async function saveCatalog(next) {
    setSavingCatalog(true);
    try {
      const nw = next.nw_fee_bands; const sec = next.security_fee_bands;
      const payload = {
        nw_under_limit_zar: nw[0]?.zar ?? 0,
        nw_at_or_above_limit_zar: nw[1]?.zar ?? nw[0]?.zar ?? 0,
        security_under_limit_zar: sec[0]?.zar ?? 0,
        security_at_or_above_limit_zar: sec[1]?.zar ?? sec[0]?.zar ?? 0,
        trial_months: next.trial_months,
        grace_days: next.grace_days,
        usd_exchange_rate: next.usd_exchange_rate,
        nw_fee_bands: next.nw_fee_bands,
        security_fee_bands: next.security_fee_bands,
        issuer_details: next.issuer_details,
        updated_at: new Date().toISOString(),
        updated_by_user_id: user?.id || null,
      };
      const { data, error } = await supabase.from("platform_billing_catalog")
        .update(payload).eq("id", "default").select("*").single();
      if (error) throw error;
      setCatalog(normalizeBillingCatalog(data));
      setSettingsOpen(false);
      toast.success("Billing settings saved.");
    } catch (err) {
      console.error(err);
      toast.error(err.message || "Could not save settings (migration applied?).");
    } finally {
      setSavingCatalog(false);
    }
  }

  function openCustom(org) {
    setCustomOrg(org);
    setCustomZar(org.annual_fee_zar == null ? "" : String(org.annual_fee_zar));
    setCustomUsd(org.annual_fee_usd == null ? "" : String(org.annual_fee_usd));
    setCustomCurrency(String(org.billing_currency || "ZAR").toUpperCase());
  }

  if (!allowed) {
    return (
      <div className="min-h-screen bg-gray-100 dark:bg-gray-900 p-6">
        <div className="mx-auto max-w-2xl rounded-xl bg-white dark:bg-gray-800 p-6 shadow">
          <h1 className="text-lg font-semibold text-gray-900 dark:text-white">Billing console</h1>
          <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">This console is available to Watchman platform staff only.</p>
        </div>
      </div>
    );
  }

  const activeTab = TABS.find((t) => t.key === tab);
  const bands = feeBandsFor(tab, catalog);

  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 p-4 sm:p-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <PageHeader
          title="Subscription Management"
          subtitle={`${catalog.trial_months}-month free trial · ${catalog.grace_days}-day grace · Residents are always free. SOS is never gated.`}
          backTo="/admin" backLabel="Back to admin"
        />

        {/* Header controls */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden bg-white dark:bg-gray-800" role="group" aria-label="Display currency">
            <button type="button" onClick={() => setCurrency("ZAR")} aria-pressed={currency === "ZAR"}
              className={`px-3 py-2 text-sm font-semibold ${currency === "ZAR" ? "bg-teal-700 text-white" : "text-gray-700 dark:text-gray-200"}`}>R ZAR</button>
            <button type="button" onClick={() => setCurrency("USD")} aria-pressed={currency === "USD"}
              className={`px-3 py-2 text-sm font-semibold ${currency === "USD" ? "bg-teal-700 text-white" : "text-gray-700 dark:text-gray-200"}`}>$ USD</button>
          </div>
          <button type="button" onClick={() => setSettingsOpen(true)} className="rounded-lg bg-gray-900 dark:bg-white px-3 py-2 text-sm font-medium text-white dark:text-gray-900">Settings / Fee Bands</button>
          <button type="button" onClick={() => void loadAudit()} className={btnCls}>Audit Log</button>
          <span className="text-xs text-gray-500 dark:text-gray-400">1 USD = R {catalog.usd_exchange_rate}</span>
        </div>

        {/* Top-level tabs */}
        <div className="flex gap-2" role="tablist" aria-label="Organisation type">
          {TABS.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => { setTab(t.key); setFilter("all"); setSearch(""); }}
              className={`rounded-xl px-4 py-2.5 text-sm font-semibold shadow-sm ${tab === t.key ? "bg-teal-700 text-white" : "bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200"}`}>
              {t.label}
            </button>
          ))}
        </div>

        {/* KPI strip */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            ["Organisations", kpis.total],
            [`Trial (${catalog.trial_months} mo)`, kpis.trial],
            ["Active", kpis.active],
            [`Grace (${catalog.grace_days}d)`, kpis.grace],
            ["Read-Only", kpis.readonly],
            ["Free / Sponsored", kpis.sponsored],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl bg-white dark:bg-gray-800 p-4 shadow-sm">
              <p className="text-2xl font-bold text-gray-900 dark:text-white">{value}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <span className="rounded-full bg-emerald-100 dark:bg-emerald-900/40 px-3 py-1 font-medium text-emerald-800 dark:text-emerald-200">
            Residents: Always Free ({kpis.residents.toLocaleString()})
          </span>
          <span>Annual fee total ({currency}, excl. sponsored/read-only): <strong>{formatMoney(kpis.annual, currency)}</strong></span>
          <span>· {activeTab.label} bands: {bands.map((b) => `${b.label} (${b.max_patrollers == null ? "∞" : `up to ${b.max_patrollers}`}) ${formatMoney(currency === "USD" ? b.usd : b.zar, currency)}`).join(" · ")}</span>
        </div>

        {/* Search + filters */}
        <div className="flex flex-wrap items-center gap-2">
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${activeTab.label.toLowerCase()}…`}
            className="w-full max-w-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white" aria-label="Search organisations" />
          {FILTERS.map((f) => (
            <button key={f.key} type="button" onClick={() => setFilter(f.key)} aria-pressed={filter === f.key}
              className={`rounded-full px-3 py-1.5 text-xs font-medium ${filter === f.key ? "bg-teal-700 text-white" : "bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700"}`}>
              {f.label}
            </button>
          ))}
        </div>

        {/* Table */}
        <div className="overflow-x-auto rounded-xl bg-white dark:bg-gray-800 shadow">
          {loading ? (
            <p className="p-6 text-sm text-gray-500 dark:text-gray-400">Loading organisations…</p>
          ) : filtered.length === 0 ? (
            <p className="p-6 text-sm text-gray-500 dark:text-gray-400">No {activeTab.label.toLowerCase()} match this view.</p>
          ) : (
            <table className="w-full min-w-[860px] text-sm">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-700 text-left text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  <th className="px-4 py-3">Organisation</th>
                  <th className="px-4 py-3">{activeTab.staffNoun}</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Annual fee</th>
                  <th className="px-4 py-3">Run for Free</th>
                  <th className="px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(({ org, fee, state }) => {
                  const pill = statusPill(state, catalog.trial_months);
                  const busy = busyOrgId === org.id;
                  return (
                    <tr key={org.id} className="border-b border-gray-100 dark:border-gray-700/60 align-top">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          {org._countryIso2 ? (
                            <span className="rounded bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 text-[11px] font-semibold text-gray-700 dark:text-gray-200" title={org._countryName || org._countryIso2}>
                              {String(org._countryIso2).toUpperCase()}
                            </span>
                          ) : null}
                          <span className="font-medium text-gray-900 dark:text-white">{org.name}</span>
                        </div>
                        {org.is_free_sponsored && org.sponsored_note ? (
                          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{org.sponsored_note}</p>
                        ) : null}
                        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                          {org._residentCount.toLocaleString()} residents · always free
                        </p>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-200">
                        {org._patrollerCount.toLocaleString()}
                        {fee.bandLabel ? <span className="block text-xs text-gray-500 dark:text-gray-400">{fee.bandLabel} band</span> : null}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${pill.cls}`}>{pill.text}</span>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-200">
                        <span className="font-medium">{formatMoney(currency === "USD" ? fee.usd : fee.zar, currency)}/year</span>
                        <button type="button" disabled={busy} onClick={() => openCustom(org)} className="ml-2 text-xs font-medium text-teal-700 dark:text-teal-300 underline">
                          {fee.isCustom ? "Edit Custom Price" : "Custom Price"}
                        </button>
                        <span className="block text-xs text-gray-500 dark:text-gray-400">
                          {formatMoney(fee.zar, "ZAR")} · {formatMoney(fee.usd, "USD")}{fee.isCustom ? " · custom" : " · band rate"}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <button type="button" role="switch" aria-checked={org.is_free_sponsored === true} aria-label={`Run for free: ${org.name}`}
                          disabled={busy} onClick={() => void toggleFree(org)}
                          className={`relative h-6 w-11 rounded-full transition ${org.is_free_sponsored ? "bg-teal-600" : "bg-gray-300 dark:bg-gray-600"} disabled:opacity-50`}>
                          <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${org.is_free_sponsored ? "left-[22px]" : "left-0.5"}`} />
                        </button>
                        {org.is_free_sponsored ? (
                          <button type="button" disabled={busy} onClick={() => { setNoteOrg(org); setSponsoredNoteDraft(org.sponsored_note || ""); }}
                            className="ml-2 text-xs font-medium text-teal-700 dark:text-teal-300 underline">Note</button>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1.5">
                          <button type="button" className={btnCls} onClick={() => setInvoiceOrg(org)}>Invoice</button>
                          <button type="button" className={btnCls} disabled={busy} onClick={() => { setExtendOrg(org); setExtendMonths(6); }}>Extend Trial</button>
                          <button type="button" className={btnCls} disabled={busy} onClick={() => setPaymentOrg(org)}>Record Payment</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Fees count patrollers/staff only — residents are never billed. Expiry moves editing features to read-only after trial + grace; SOS and resident access are never gated.
        </p>
      </div>

      <FeeBandsSettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} catalog={catalog} onSave={saveCatalog} busy={savingCatalog} />
      <AuditLogDrawer open={auditOpen} onClose={() => setAuditOpen(false)} entries={auditEntries} loading={auditLoading} />

      <InvoiceGeneratorModal
        open={Boolean(invoiceOrg)}
        onClose={() => setInvoiceOrg(null)}
        org={invoiceOrg}
        fee={invoiceOrg ? effectiveAnnualFee(invoiceOrg, invoiceOrg._patrollerCount, catalog) : null}
        catalog={catalog}
        onPrintLog={async (data) => {
          if (invoiceOrg) await supabase.rpc("admin_manage_org_billing", { p_org_id: invoiceOrg.id, p_action: "log_invoice", p_payload: data });
        }}
      />

      <RecordPaymentModal
        open={Boolean(paymentOrg)}
        onClose={() => setPaymentOrg(null)}
        org={paymentOrg}
        fee={paymentOrg ? effectiveAnnualFee(paymentOrg, paymentOrg._patrollerCount, catalog) : null}
        catalog={catalog}
        busy={busyOrgId != null}
        onSubmit={async (payload) => {
          if (!paymentOrg) return;
          const ok = await manage(paymentOrg, "record_payment", payload);
          if (ok) setPaymentOrg(null);
        }}
      />

      {customOrg ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Custom price">
          <form className="w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl" onSubmit={async (e) => {
            e.preventDefault();
            const ok = await manage(customOrg, "set_fee_override", {
              annual_fee_zar: customZar === "" ? null : Number(customZar),
              annual_fee_usd: customUsd === "" ? null : Number(customUsd),
              billing_currency: customCurrency,
            });
            if (ok) setCustomOrg(null);
          }}>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Custom Price — {customOrg.name}</h2>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">Leave both amounts blank to reset to the automatic band rate.</p>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">ZAR / year
                <input className={inputCls} type="number" min="0" value={customZar} onChange={(e) => setCustomZar(e.target.value)} placeholder={`Band ${formatMoney(effectiveAnnualFee(customOrg, customOrg._patrollerCount, catalog).zar, "ZAR")}`} />
              </label>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">USD / year
                <input className={inputCls} type="number" min="0" value={customUsd} onChange={(e) => setCustomUsd(e.target.value)} placeholder={`Band ${formatMoney(effectiveAnnualFee(customOrg, customOrg._patrollerCount, catalog).usd, "USD")}`} />
              </label>
            </div>
            <label className="mt-3 block text-xs font-medium text-gray-600 dark:text-gray-300">Billing currency
              <select className={inputCls} value={customCurrency} onChange={(e) => setCustomCurrency(e.target.value)}>
                <option value="ZAR">ZAR (R)</option>
                <option value="USD">USD ($)</option>
              </select>
            </label>
            <div className="mt-5 flex gap-2">
              <button type="submit" disabled={busyOrgId != null} className="flex-1 rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">Save custom price</button>
              <button type="button" onClick={() => setCustomOrg(null)} className="rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200">Cancel</button>
            </div>
          </form>
        </div>
      ) : null}

      {extendOrg ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Extend trial">
          <form className="w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl" onSubmit={async (e) => {
            e.preventDefault();
            const ok = await manage(extendOrg, "extend_trial", { months: Number(extendMonths) || 6 });
            if (ok) setExtendOrg(null);
          }}>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Extend Trial — {extendOrg.name}</h2>
            <label className="mt-3 block text-xs font-medium text-gray-600 dark:text-gray-300">Extend by (months)
              <input className={inputCls} type="number" min="1" value={extendMonths} onChange={(e) => setExtendMonths(e.target.value)} />
            </label>
            <div className="mt-5 flex gap-2">
              <button type="submit" disabled={busyOrgId != null} className="flex-1 rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">Extend trial</button>
              <button type="button" onClick={() => setExtendOrg(null)} className="rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200">Cancel</button>
            </div>
          </form>
        </div>
      ) : null}

      {noteOrg ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Sponsored note">
          <form className="w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl" onSubmit={async (e) => {
            e.preventDefault();
            const ok = await manage(noteOrg, "toggle_free", { is_free_sponsored: true, sponsored_note: sponsoredNoteDraft.trim() || null });
            if (ok) setNoteOrg(null);
          }}>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Run for Free — {noteOrg.name}</h2>
            <label className="mt-3 block text-xs font-medium text-gray-600 dark:text-gray-300">Sponsored note (optional)
              <input className={inputCls} value={sponsoredNoteDraft} onChange={(e) => setSponsoredNoteDraft(e.target.value)} placeholder="e.g. Founding sponsor — community partner" />
            </label>
            <div className="mt-5 flex gap-2">
              <button type="submit" disabled={busyOrgId != null} className="flex-1 rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">Run for free</button>
              <button type="button" onClick={() => setNoteOrg(null)} className="rounded-lg border border-gray-300 dark:border-gray-600 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200">Cancel</button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}

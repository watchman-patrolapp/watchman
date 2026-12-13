import { useEffect, useState } from "react";
import { supabase } from "../supabase/client";

/** Safe default before the migration is applied / RPC unavailable: never lock out. */
export const DEFAULT_ENTITLEMENT = Object.freeze({
  billing_state: "active",
  billingState: "active",
  is_writable: true,
  isWritable: true,
  show_banner: false,
  is_free_sponsored: false,
  trial_ends_at: null,
  paid_until: null,
  grace_ends_at: null,
  days_remaining: null,
});

export function normalizeEntitlement(raw) {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_ENTITLEMENT };
  const state = String(raw.billing_state || raw.billingState || "active");
  return {
    ...DEFAULT_ENTITLEMENT,
    ...raw,
    billing_state: state,
    billingState: state,
    is_writable: raw.is_writable ?? raw.isWritable ?? state !== "expired_readonly",
    isWritable: raw.is_writable ?? raw.isWritable ?? state !== "expired_readonly",
    show_banner: Boolean(raw.show_banner),
  };
}

/**
 * Calls get_org_billing_entitlement RPC. Graceful degradation: any failure
 * (RPC missing pre-migration, network, no org) defaults to active/writable
 * with no banner, so residents/SOS are never gated by a billing lookup miss.
 */
export function useOrgEntitlement(orgId) {
  const [entitlement, setEntitlement] = useState({ ...DEFAULT_ENTITLEMENT });
  const [loading, setLoading] = useState(Boolean(orgId));

  useEffect(() => {
    let cancelled = false;
    if (!orgId) {
      setEntitlement({ ...DEFAULT_ENTITLEMENT });
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    void (async () => {
      try {
        const { data, error } = await supabase.rpc("get_org_billing_entitlement", { p_org_id: orgId });
        if (cancelled) return;
        if (error) {
          setEntitlement({ ...DEFAULT_ENTITLEMENT });
          return;
        }
        setEntitlement(normalizeEntitlement(data));
      } catch {
        if (!cancelled) setEntitlement({ ...DEFAULT_ENTITLEMENT });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [orgId]);

  return { entitlement, loading };
}

export default useOrgEntitlement;

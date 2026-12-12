import { supabase } from "../supabase/client";
import { isRpcNotFoundError } from "./isRpcNotFound";
import { parsePatrolTime } from "./watchTime";
import { refreshWidgets } from "../geo/widgetBridge";

export const NOTICE_PIN_MS = 12 * 60 * 60 * 1000;
export const NOTICE_LIFE_MS = 24 * 60 * 60 * 1000;

function timeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const ms = parsePatrolTime(value)?.getTime();
  return Number.isFinite(ms) ? ms : 0;
}

export function noticePinnedUntil(row) {
  return timeMs(row?.pinned_until) || (timeMs(row?.created_at) ? timeMs(row.created_at) + NOTICE_PIN_MS : 0);
}

export function noticeActivityUntil(row) {
  return timeMs(row?.activity_until) || (timeMs(row?.created_at) ? timeMs(row.created_at) + NOTICE_LIFE_MS : 0);
}

export function isPinnedAreaBroadcast(row, now = Date.now()) {
  const created = timeMs(row?.created_at);
  if (!created) return false;
  return now >= created && now < noticePinnedUntil(row) && now < noticeActivityUntil(row);
}

export function isActivityAreaBroadcast(row, now = Date.now()) {
  const created = timeMs(row?.created_at);
  if (!created) return false;
  return now >= noticePinnedUntil(row) && now < noticeActivityUntil(row);
}

export function formatClockTime(value) {
  const ms = typeof value === "number" ? value : timeMs(value);
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString("en-ZA", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Africa/Johannesburg",
  });
}

export function formatNoticeRemaining(untilMs, now = Date.now()) {
  const left = untilMs - now;
  if (left <= 0) return "";
  const minutes = Math.max(1, Math.round(left / 60000));
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.max(1, Math.round(minutes / 60));
  return `${hours}h left`;
}

export function areaBroadcastAsActivityRow(row) {
  return {
    id: row.id,
    incident_type: row.headline || "Neighbourhood notice",
    description: row.body,
    status: "notice",
    submitted_at: row.created_at,
    created_at: row.created_at,
    location_label: null,
    reporter_label: row.author_name || "Neighbourhood watch",
    is_sos: false,
    is_notice: true,
    resolved_at: null,
    pinned_until: row.pinned_until,
    activity_until: row.activity_until,
    edited_at: row.edited_at || null,
    author_id: row.author_id || null,
    author_badge: row.author_badge || null,
  };
}

export function isMissingAreaBroadcastHideSchema(error) {
  if (!error) return false;
  if (isRpcNotFoundError(error)) return true;
  const msg = `${error.message || ""} ${error.details || ""} ${error.hint || ""}`.toLowerCase();
  return (
    msg.includes("schema cache") ||
    msg.includes("hide_area_broadcast") ||
    msg.includes("restore_area_broadcast") ||
    msg.includes("edit_area_broadcast") ||
    msg.includes("list_hidden_area_broadcasts") ||
    (msg.includes("column") && msg.includes("does not exist") && (msg.includes("hidden_") || msg.includes("edited_at")))
  );
}

export function areaBroadcastActionError(error, fallback) {
  if (isMissingAreaBroadcastHideSchema(error)) {
    return "Hiding broadcasts isn't available yet. Please try again later.";
  }
  const message = String(error?.message || "").replace(/^ERROR:\s*/i, "").trim();
  return message || fallback;
}

/**
 * Realtime payloads are untrusted for content: a spoofed broadcast must not
 * hide or overwrite notices. Callers treat subscribeAreaBroadcasts events as
 * invalidation signals and refetch via listAreaBroadcasts instead. Kept as a
 * no-op for compatibility so no caller can accidentally apply payload text.
 */
export function applyAreaBroadcastChange(rows) {
  return rows;
}

export async function listAreaBroadcasts(limit = 20) {
  const { data, error } = await supabase.rpc("list_area_broadcasts", { p_limit: limit });
  return { data: data || [], error };
}

export async function postAreaBroadcast({ headline, body, suburbId = null }) {
  let result = await supabase.rpc("post_area_broadcast", {
    p_headline: headline,
    p_body: body,
    ...(suburbId ? { p_suburb_id: suburbId } : { p_suburb_id: null }),
  });
  // Pre-migration fallback: the 3-arg RPC does not exist yet, retry the 2-arg form.
  if (result.error && isRpcNotFoundError(result.error)) {
    result = await supabase.rpc("post_area_broadcast", {
      p_headline: headline,
      p_body: body,
    });
  }
  const { data, error } = result;
  if (!error) void refreshWidgets();
  return { data, error };
}

/** "Moderator · <Suburb>" badge text for a broadcast / queue row. */
export function moderatorBadgeLabel(row) {
  if (row?.author_badge !== "moderator") return authorBadgeLabel(row?.author_badge);
  const suburb = String(row?.suburb_name || "").trim();
  return suburb ? `Moderator · ${suburb}` : "Moderator";
}

export async function hideAreaBroadcast(id, reason) {
  const { data, error } = await supabase.rpc("hide_area_broadcast", {
    p_id: id,
    p_reason: reason ?? null,
  });
  return { data, error };
}

export async function restoreAreaBroadcast(id) {
  const { data, error } = await supabase.rpc("restore_area_broadcast", { p_id: id });
  return { data, error };
}

export const AUTHOR_BADGE_LABELS = Object.freeze({
  street_rep: "Street rep",
  moderator: "Moderator",
});

export function authorBadgeLabel(badge) {
  return AUTHOR_BADGE_LABELS[badge] || "";
}

/** Notices left today for a street rep / moderator. null = unlimited (staff) or unknown. */
export async function getMyAreaBroadcastQuota() {
  const { data, error } = await supabase.rpc("my_area_broadcast_quota");
  if (error) return { data: null, error: isRpcNotFoundError(error) ? null : error };
  return { data: typeof data === "number" ? data : null, error: null };
}

export async function editAreaBroadcast(id, { headline, body }) {
  const { data, error } = await supabase.rpc("edit_area_broadcast", {
    p_id: id,
    p_headline: headline,
    p_body: body,
  });
  return { data, error };
}

export async function listHiddenAreaBroadcasts(limit = 30) {
  const { data, error } = await supabase.rpc("list_hidden_area_broadcasts", { p_limit: limit });
  return { data: data || [], error };
}

export function subscribeAreaBroadcasts(organizationId, onChange) {
  if (!organizationId || typeof onChange !== "function") return () => {};
  const filter = { filter: `organization_id=eq.${organizationId}` };
  const topic = `area-broadcasts-${organizationId}`;
  const invalidate = () => onChange({ eventType: "UPDATE", new: {}, isInvalidation: true });
  const channel = supabase
    .channel(topic, { config: { private: true } })
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "area_broadcasts", ...filter },
      invalidate
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "area_broadcasts", ...filter },
      invalidate
    )
    .on("broadcast", { event: "UPDATE" }, (message) => {
      const row = message?.payload || {};
      if (row.organization_id && row.organization_id !== organizationId) return;
      invalidate();
    });
  channel.subscribe();
  return () => {
    supabase.removeChannel(channel);
  };
}

export async function notifyResidentEvent(payload) {
  try {
    await supabase.functions.invoke("notify-resident-event", { body: payload });
  } catch (err) {
    console.warn("notify-resident-event:", err?.message || err);
  }
}

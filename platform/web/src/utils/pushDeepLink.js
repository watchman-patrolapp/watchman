/**
 * Push-notification deep-link resolution (pure, unit-tested).
 *
 * Every sender (platform/supabase/functions/notify-*) puts a `url` path and/or
 * a `tag`/`type` discriminator in the FCM `data` payload. This resolver turns
 * any of those payloads — including already-deployed ones — into a safe
 * in-app route or a Play Store action, with a dashboard fallback for anything
 * unknown or malformed. No Edge Function redeploy is required.
 *
 * Payload inventory (all string-valued, per FCM):
 *  - notify-chat-message:    { url: "/sos"|"/chat", tag: "sos_street"|"emergency_chat",
 *                              senderId, visibility, isCritical, messageId?, roomId? }
 *  - notify-incident-status: { url: "/resident/activity", incidentId, status }
 *  - notify-resident-event:  { url, tag } where tag/url are one of
 *                              vouch/membership -> /profile, broadcast -> /resident,
 *                              wishlist -> /admin/needs?tab=offers
 *  - notify-app-update:      { type: "app_update", tag: "app_update", version_code,
 *                              version_name, store_url, url: <Play Store URL> }
 */

export const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=za.co.africuz.watchman";
export const PUSH_FALLBACK_PATH = "/dashboard";

/** Internal paths the senders are known to use. Generic urls must match one. */
const KNOWN_PATHS = new Set([
  "/chat",
  "/sos",
  "/resident",
  "/resident/activity",
  "/resident/sos",
  "/dashboard",
  "/profile",
  "/admin/needs",
  "/incidents",
  "/equipment/mine",
]);

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function str(value) {
  return value == null ? "" : String(value).trim();
}

function validId(value) {
  const id = str(value);
  return ID_PATTERN.test(id) ? id : "";
}

/**
 * Accepts only same-app absolute paths ("/chat?room=…"). Rejects scheme URLs,
 * protocol-relative URLs, backslashes and control characters so a hostile or
 * buggy payload can never navigate the WebView off-app.
 */
function hasControlOrBackslash(s) {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 92 || code < 32 || code === 127) return true;
  }
  return false;
}

export function sanitizeInternalPath(value) {
  const raw = str(value);
  if (!raw || raw.length > 512) return "";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "";
  if (hasControlOrBackslash(raw)) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
  const pathPart = raw.split(/[?#]/)[0];
  if (!KNOWN_PATHS.has(pathPart)) return "";
  return raw;
}

/** First https store URL from the payload, else the canonical listing. */
export function resolveStoreUrl(data) {
  for (const candidate of [str(data?.store_url), str(data?.storeUrl), str(data?.url)]) {
    if (/^https:\/\//i.test(candidate) && candidate.length <= 512 && !hasControlOrBackslash(candidate) && !/\s/.test(candidate)) {
      return candidate;
    }
  }
  return PLAY_STORE_URL;
}

function isAppUpdate(data, tag, type) {
  return type === "app_update" || tag === "app_update";
}

/**
 * Resolve an FCM/Capacitor push `data` payload to a navigation decision:
 *   { kind: "play-store", path: null, storeUrl }
 *   { kind: "route",      path: "/…" }
 *   { kind: "fallback",   path: "/dashboard" }
 */
export function resolvePushDeepLink(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { kind: "fallback", path: PUSH_FALLBACK_PATH, storeUrl: null };
  }
  const tag = str(data.tag).toLowerCase();
  const type = str(data.type).toLowerCase();
  const kindField = str(data.kind).toLowerCase();
  const isCritical = str(data.isCritical ?? data.is_critical).toLowerCase() === "true";
  const senderUrl = sanitizeInternalPath(data.url);

  if (isAppUpdate(data, tag, type)) {
    return { kind: "play-store", path: null, storeUrl: resolveStoreUrl(data) };
  }

  // Tag/kind routing wins over the sender url so a mismatched pair still lands
  // in the right place.
  if (tag === "sos_street" || kindField === "sos" || isCritical) {
    return { kind: "route", path: "/sos", storeUrl: null };
  }
  if (tag === "emergency_chat" || kindField === "chat") {
    const roomId = validId(data.roomId ?? data.room_id);
    return { kind: "route", path: roomId ? `/chat?room=${encodeURIComponent(roomId)}` : "/chat", storeUrl: null };
  }
  if (tag === "vouch" || tag === "membership" || kindField === "membership") {
    return { kind: "route", path: "/profile", storeUrl: null };
  }
  if (tag === "broadcast" || kindField === "broadcast") {
    return { kind: "route", path: "/resident", storeUrl: null };
  }
  const incidentId = validId(data.incidentId ?? data.incident_id);
  if (incidentId || tag === "incident_status" || kindField === "incident_status") {
    return {
      kind: "route",
      path: incidentId ? `/resident/activity?incidentId=${encodeURIComponent(incidentId)}` : "/resident/activity",
      storeUrl: null,
    };
  }

  // Known sender urls (covers wishlist "/admin/needs?tab=offers" and any
  // future payload that ships a trusted internal path).
  if (senderUrl) {
    if (senderUrl.startsWith("/chat")) {
      const roomId = validId(data.roomId ?? data.room_id);
      if (!/[?&]room=/.test(senderUrl) && roomId) {
        return { kind: "route", path: `${senderUrl}?room=${encodeURIComponent(roomId)}`, storeUrl: null };
      }
    }
    return { kind: "route", path: senderUrl, storeUrl: null };
  }

  return { kind: "fallback", path: PUSH_FALLBACK_PATH, storeUrl: null };
}

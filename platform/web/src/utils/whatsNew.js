/**
 * "What's New" gating: shown once per app version to signed-in users.
 * Pure helpers + a storage adapter so the logic is unit-testable without a DOM.
 */

export const WHATS_NEW_SEEN_KEY = "watchman_whats_new_seen_version";
export const WHATS_NEW_OPEN_EVENT = "watchman-open-whats-new";

/** Routes where the sheet must never appear (auth screens, SOS flows, boot). */
export const WHATS_NEW_BLOCKED_PATHS = [
  "/",
  "/login",
  "/register",
  "/forgot-password",
  "/update-password",
  "/confirm-email",
  "/sos",
  "/resident/sos",
  "/security/sos",
];

export function normalizeVersion(value) {
  if (value == null) return "";
  const raw = String(value).trim().replace(/^v/i, "");
  return /^[0-9A-Za-z._+ -]{1,40}$/.test(raw) ? raw : "";
}

/**
 * The version the sheet should consider "current" on this device.
 * Native Android reports the installed version via Capacitor App.getInfo();
 * web falls back to the release-notes version bundled with the assets.
 */
export function resolveEffectiveVersion({ infoVersion, fallbackVersion } = {}) {
  return normalizeVersion(infoVersion) || normalizeVersion(fallbackVersion);
}

export function isWhatsNewBlockedPath(pathname) {
  const path = String(pathname || "").split(/[?#]/)[0] || "/";
  return WHATS_NEW_BLOCKED_PATHS.includes(path);
}

function defaultStorage() {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getSeenWhatsNewVersion(storage) {
  try {
    const store = storage ?? defaultStorage();
    if (!store?.getItem) return "";
    return normalizeVersion(store.getItem(WHATS_NEW_SEEN_KEY));
  } catch {
    return "";
  }
}

export function markWhatsNewSeen(version, storage) {
  const normalized = normalizeVersion(version);
  if (!normalized) return false;
  try {
    const store = storage ?? defaultStorage();
    if (!store?.setItem) return false;
    store.setItem(WHATS_NEW_SEEN_KEY, normalized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Auto-show decision. Requires a signed-in user, an unblocked route, a known
 * version that still matches the bundled release notes (so an older installed
 * APK never shows newer notes), and no recorded dismissal for that version.
 */
export function shouldShowWhatsNew({
  isAuthenticated,
  pathname,
  effectiveVersion,
  releaseVersion,
  seenVersion,
  termsPending = false,
} = {}) {
  if (!isAuthenticated || termsPending) return false;
  if (isWhatsNewBlockedPath(pathname)) return false;
  const current = normalizeVersion(effectiveVersion);
  const release = normalizeVersion(releaseVersion);
  if (!current || !release || current !== release) return false;
  return normalizeVersion(seenVersion) !== current;
}

/** Ask the mounted WhatsNewHost to (re)open the sheet, e.g. from About/Profile. */
export function openWhatsNew() {
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(WHATS_NEW_OPEN_EVENT));
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

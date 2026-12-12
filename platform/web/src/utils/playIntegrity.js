/**
 * Google Play Integrity attestation (Android native only, never blocking).
 *
 * Every call resolves; failures return { ok: true, skipped: true } so login
 * and emergency SOS are never blocked by Play Services / network issues.
 * Server-side mode is controlled by PLAY_INTEGRITY_MODE in Supabase secrets
 * (log_only by default); this helper only collects and forwards the token.
 */
import { Capacitor } from "@capacitor/core";

export const PLAY_INTEGRITY_ACTIONS = ["session", "sos", "signup", "manual"];
export const SESSION_ATTESTED_KEY = "wm-play-integrity-session-attested";

let sessionAttested = false;
let inFlight = null;

export function isPlayIntegrityAction(action) {
    return PLAY_INTEGRITY_ACTIONS.includes(action);
}

/** True only for the installed Android app. */
export function isAndroidNativePlatform(capacitor = Capacitor) {
    try {
        return (
            typeof capacitor?.isNativePlatform === "function" &&
            capacitor.isNativePlatform() &&
            capacitor.getPlatform() === "android"
        );
    } catch {
        return false;
    }
}

function bytesToBase64Url(bytes) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function utf8Bytes(text) {
    return new TextEncoder().encode(text);
}

/**
 * Base64URL nonce (>= 16 decoded bytes) binding user, action and timestamp,
 * plus 32 bytes of cryptographic randomness.
 */
export function generatePlayIntegrityNonce({
    userId = "",
    action = "session",
    nowMs = Date.now(),
    randomBytes,
} = {}) {
    const random = randomBytes ?? new Uint8Array(32);
    if (!(random instanceof Uint8Array) || random.length < 16) {
        throw new Error("randomBytes must be at least 16 bytes");
    }
    const binding = utf8Bytes(`${userId || "anon"}|${action}|${Math.floor(nowMs)}`);
    const combined = new Uint8Array(random.length + binding.length);
    combined.set(random, 0);
    combined.set(binding, random.length);
    return bytesToBase64Url(combined);
}

function defaultRandomBytes() {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
}

/** Optional VITE_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER; null when unset/invalid. */
export function resolveCloudProjectNumber(value) {
    if (value == null) return null;
    const trimmed = String(value).trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Session checks run once per app session; other actions always run. */
export function shouldRunAttestation(action, { alreadyAttested = false, storageFlag = false } = {}) {
    if (action !== "session") return true;
    return !alreadyAttested && !storageFlag;
}

function readSessionStorageFlag(storage) {
    try {
        return storage?.getItem(SESSION_ATTESTED_KEY) === "1";
    } catch {
        return false;
    }
}

function markSessionAttested(storage, markStorage = true) {
    sessionAttested = true;
    if (!markStorage) return;
    try {
        storage?.setItem(SESSION_ATTESTED_KEY, "1");
    } catch {
        // sessionStorage unavailable (private mode): module guard still applies.
    }
}

async function defaultInvoke(body) {
    const { supabase } = await import("../supabase/client");
    return supabase.functions.invoke("verify-play-integrity", { body });
}

function defaultPlugin() {
    return Capacitor.registerPlugin("PlayIntegrity");
}

/**
 * Collect a Play Integrity token and verify it server-side.
 * Never throws and never blocks the caller on failure.
 *
 * @param {string} action one of session|sos|signup|manual
 * @param {object} [deps] injection seams for unit tests
 */
export async function attestPlayIntegrity(action = "session", deps = {}) {
    const safeAction = isPlayIntegrityAction(action) ? action : "session";
    const capacitor = deps.capacitor ?? Capacitor;
    const storage = deps.storage ?? (typeof sessionStorage !== "undefined" ? sessionStorage : null);
    const nowMs = deps.nowMs ?? Date.now();

    try {
        if (!isAndroidNativePlatform(capacitor)) {
            return { ok: true, skipped: true, reason: "not_android_native" };
        }
        if (
            safeAction === "session" &&
            !shouldRunAttestation(safeAction, {
                alreadyAttested: sessionAttested,
                storageFlag: readSessionStorageFlag(storage),
            })
        ) {
            return { ok: true, skipped: true, reason: "already_attested" };
        }
        if (inFlight) return inFlight;

        inFlight = (async () => {
            const userId = deps.userId ?? (await deps.getUserId?.().catch(() => null)) ?? "";
            const nonce = generatePlayIntegrityNonce({
                userId: String(userId ?? ""),
                action: safeAction,
                nowMs,
                randomBytes: deps.randomBytes ?? defaultRandomBytes(),
            });
            const cloudProjectNumber =
                deps.cloudProjectNumber ??
                resolveCloudProjectNumber(
                    typeof import.meta?.env?.VITE_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER !== "undefined"
                        ? import.meta.env.VITE_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER
                        : null,
                );
            const plugin = deps.plugin ?? defaultPlugin();
            const tokenResult = await plugin.requestIntegrityToken({
                nonce,
                ...(cloudProjectNumber != null ? { cloudProjectNumber } : {}),
            });
            const integrityToken = tokenResult?.token;
            if (!integrityToken) {
                return { ok: true, skipped: true, reason: "no_token" };
            }
            const invoke = deps.invoke ?? defaultInvoke;
            const { data, error } = await invoke({ integrityToken, nonce, action: safeAction });
            if (error) {
                // log_only server-side: an invoke error must not surface.
                return { ok: true, skipped: true, reason: "invoke_error", data: data ?? null };
            }
            if (safeAction === "session") markSessionAttested(storage, deps.markStorage !== false);
            return { ok: data?.ok !== false, skipped: false, data: data ?? null };
        })();

        try {
            return await inFlight;
        } finally {
            inFlight = null;
        }
    } catch {
        inFlight = null;
        return { ok: true, skipped: true, reason: "attestation_failed" };
    }
}

/** Test/support seam: reset the module-level once-per-session guard. */
export function resetPlayIntegritySessionGuardForTests() {
    sessionAttested = false;
    inFlight = null;
}

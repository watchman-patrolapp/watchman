/**
 * Pure Google Play Integrity verdict logic + service-account JWT signing
 * (unit-testable, no I/O, zero external dependencies — Web Crypto only).
 *
 * The Edge Function in verify-play-integrity exchanges a service-account
 * JWT (RS256, signed here) for an OAuth2 token, calls Google's
 * decodeIntegrityToken API, and feeds the payload to evaluateIntegrityPayload.
 */

export const PLAY_INTEGRITY_PACKAGE_NAME = "za.co.africuz.watchman";
export const PLAY_INTEGRITY_MAX_AGE_MS = 5 * 60 * 1000;
export const PLAY_INTEGRITY_MAX_CLOCK_SKEW_MS = 60 * 1000;
export const PLAY_INTEGRITY_SCOPE = "https://www.googleapis.com/auth/playintegrity";
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

export const PLAY_INTEGRITY_ACTIONS = ["session", "sos", "signup", "manual"] as const;
export type PlayIntegrityAction = (typeof PLAY_INTEGRITY_ACTIONS)[number];
export type PlayIntegrityMode = "log_only" | "enforce";

export function isPlayIntegrityAction(value: unknown): value is PlayIntegrityAction {
  return (
    typeof value === "string" &&
    (PLAY_INTEGRITY_ACTIONS as readonly string[]).includes(value)
  );
}

/** `'enforce'` only when explicitly configured; anything else stays log-only. */
export function resolveIntegrityMode(envVal: string | null | undefined): PlayIntegrityMode {
  return typeof envVal === "string" && envVal.trim().toLowerCase() === "enforce"
    ? "enforce"
    : "log_only";
}

/** Constant-time equality for equal-length strings; unequal lengths fail fast. */
export function timingSafeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function base64UrlDecodeToBytes(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Nonce comparison that tolerates Google re-encoding the nonce without
 * padding / with the standard alphabet, while staying constant-time on the
 * decoded bytes (or the raw strings when decoding fails).
 */
export function nonceMatches(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string" || !actual || !expected) return false;
  if (timingSafeStringEqual(actual, expected)) return true;
  const a = base64UrlDecodeToBytes(actual);
  const b = base64UrlDecodeToBytes(expected);
  if (a && b) return bytesEqual(a, b);
  // Fall back to padding-insensitive string comparison.
  return timingSafeStringEqual(actual.replace(/=+$/, ""), expected.replace(/=+$/, ""));
}

export interface IntegrityEvaluation {
  passed: boolean;
  reason: string;
  appVerdict: string | null;
  deviceVerdicts: string[];
  accountVerdict: string | null;
  packageName: string | null;
}

export interface EvaluateIntegrityOptions {
  expectedPackageName?: string;
  expectedNonce: string;
  nowMs?: number;
  maxAgeMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * Evaluate a decoded Play Integrity payload.
 * Accepts either the full decodeIntegrityToken response ({ tokenPayloadExternal })
 * or the token payload itself.
 */
export function evaluateIntegrityPayload(
  payload: unknown,
  options: EvaluateIntegrityOptions,
): IntegrityEvaluation {
  const expectedPackageName = options.expectedPackageName ?? PLAY_INTEGRITY_PACKAGE_NAME;
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? PLAY_INTEGRITY_MAX_AGE_MS;

  const base: IntegrityEvaluation = {
    passed: false,
    reason: "decode_error",
    appVerdict: null,
    deviceVerdicts: [],
    accountVerdict: null,
    packageName: null,
  };

  const root = asRecord(payload);
  if (!root) return { ...base };

  const body = asRecord(root.tokenPayloadExternal) ?? root;
  const requestDetails = asRecord(body.requestDetails);
  const appIntegrity = asRecord(body.appIntegrity);
  const deviceIntegrity = asRecord(body.deviceIntegrity);
  const accountIntegrity = asRecord(body.accountIntegrity);

  if (!requestDetails || !appIntegrity || !deviceIntegrity) {
    return { ...base };
  }

  base.appVerdict = strOrNull(appIntegrity.appRecognitionVerdict);
  base.packageName = strOrNull(appIntegrity.packageName) ??
    strOrNull(requestDetails.requestPackageName);
  base.deviceVerdicts = Array.isArray(deviceIntegrity.deviceRecognitionVerdict)
    ? deviceIntegrity.deviceRecognitionVerdict.filter((v): v is string => typeof v === "string")
    : [];
  base.accountVerdict = strOrNull(accountIntegrity?.appLicensingVerdict);

  // 1. Package binding.
  const requestPackageName = strOrNull(requestDetails.requestPackageName);
  if (requestPackageName !== expectedPackageName) {
    return { ...base, reason: "package_mismatch" };
  }
  if (base.packageName && base.packageName !== requestPackageName) {
    return { ...base, reason: "package_mismatch" };
  }

  // 2. Nonce binding (constant-time).
  if (!nonceMatches(requestDetails.nonce, options.expectedNonce)) {
    return { ...base, reason: "nonce_mismatch" };
  }

  // 3. Freshness: reject stale tokens and future tokens beyond 60s skew.
  const tsRaw = requestDetails.timestampMillis;
  const ts = typeof tsRaw === "number" ? tsRaw : Number(tsRaw);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ...base, reason: "decode_error" };
  }
  if (nowMs - ts > maxAgeMs || ts - nowMs > PLAY_INTEGRITY_MAX_CLOCK_SKEW_MS) {
    return { ...base, reason: "token_expired" };
  }

  // 4. App recognition.
  if (base.appVerdict !== "PLAY_RECOGNIZED") {
    return { ...base, reason: "play_not_recognized" };
  }

  // 5. Device integrity.
  const deviceOk = base.deviceVerdicts.includes("MEETS_DEVICE_INTEGRITY") ||
    base.deviceVerdicts.includes("MEETS_STRONG_INTEGRITY");
  if (!deviceOk) {
    return { ...base, reason: "device_integrity_failed" };
  }

  return { ...base, passed: true, reason: "ok" };
}

// ---------------------------------------------------------------------------
// Service-account JWT (RS256 via Web Crypto — no external SDK)
// ---------------------------------------------------------------------------

export interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const textEncoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  const normalized = pem.replace(/\\n/g, "\n");
  const b64 = normalized
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  if (!b64) throw new Error("empty private_key");
  const binary = atob(b64);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
  return der;
}

/**
 * Mint a signed service-account JWT for the OAuth2 jwt-bearer exchange.
 * Claims: iss/sub = client_email, aud = token endpoint, scope, iat, exp (+1h).
 */
export async function createGoogleServiceAccountJwt(
  serviceAccount: GoogleServiceAccount,
  scope: string,
  nowSec: number,
): Promise<string> {
  const clientEmail = serviceAccount?.client_email?.trim();
  if (!clientEmail) throw new Error("service account missing client_email");
  if (!serviceAccount?.private_key) throw new Error("service account missing private_key");
  if (!Number.isFinite(nowSec)) throw new Error("nowSec must be finite");

  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: clientEmail,
    scope,
    aud: GOOGLE_OAUTH_TOKEN_URL,
    exp: nowSec + 3600,
    iat: nowSec,
  };
  const signingInput = `${base64UrlEncode(textEncoder.encode(JSON.stringify(header)))}.${
    base64UrlEncode(textEncoder.encode(JSON.stringify(claims)))
  }`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(serviceAccount.private_key) as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    textEncoder.encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

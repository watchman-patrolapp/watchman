/**
 * Shared auth helpers for Watchman edge functions.
 * Import with a relative path, e.g. `../_shared/auth.ts`.
 */
const textEncoder = new TextEncoder();

/** Production web origin (P1-6 allowlist). */
export const PRODUCTION_WEB_ORIGIN = "https://watchman-eight.vercel.app";
/** Capacitor native origins. */
export const CAPACITOR_ORIGINS: readonly string[] = [
  "https://localhost",
  "capacitor://localhost",
];

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/$/, "");
}

function parseAllowedOriginsEnv(): string[] {
  try {
    const raw = Deno.env.get("ALLOWED_ORIGINS") ?? "";
    return raw
      .split(",")
      .map(normalizeOrigin)
      .filter((o) => o.length > 0 && o !== "*");
  } catch {
    // No --allow-env (e.g. `deno test --allow-read`): fall back to defaults.
    return [];
  }
}

/**
 * Allowlist check for CORS (P1-6): production web, Capacitor, local dev
 * (`http://localhost:*` / `http://127.0.0.1:*`), plus any extra origins
 * (the `ALLOWED_ORIGINS` env override, comma-separated, passed in by
 * `corsHeaders`). A `*` extra is never honoured as a reflection source.
 */
export function isOriginAllowed(
  origin: string | null,
  extraOrigins: readonly string[] = [],
): boolean {
  if (!origin) return false;
  const o = normalizeOrigin(origin);
  if (
    o === PRODUCTION_WEB_ORIGIN ||
    CAPACITOR_ORIGINS.includes(o) ||
    extraOrigins.map(normalizeOrigin).includes(o)
  ) {
    return true;
  }
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
}

export interface CorsHeadersOptions {
  /** Additional exact origins (defaults to the ALLOWED_ORIGINS env var). */
  allowedOrigins?: readonly string[];
}

/**
 * Single allowlist-based CORS helper for every Edge Function (P1-6).
 * Only allowlisted origins are reflected in
 * `Access-Control-Allow-Origin`; other/absent origins get no ACAO header
 * (non-browser callers such as cron/webhooks don't need it). Always sends
 * `Vary: Origin` so caches don't serve one origin's grant to another.
 */
export function corsHeaders(req: Request, options?: CorsHeadersOptions): Record<string, string> {
  const extra = options?.allowedOrigins ?? parseAllowedOriginsEnv();
  const origin = req.headers.get("Origin");
  const allowed = origin !== null && isOriginAllowed(origin, extra);
  return {
    ...(allowed ? { "Access-Control-Allow-Origin": normalizeOrigin(origin!) } : {}),
    Vary: "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-supabase-api-version, prefer",
    "Access-Control-Max-Age": "86400",
  };
}

/** Bearer token from the Authorization header, or null when absent/malformed. */
export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization") ?? "";
  if (!/^Bearer\s+/i.test(header)) return null;
  const token = header.replace(/^Bearer\s+/i, "").trim();
  return token.length > 0 ? token : null;
}

/** Minimum gap between password-changed emails to the same user (P1-6). */
export const PASSWORD_CHANGED_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * True when a password-changed notification was already sent to this user
 * within the cooldown window. Null/invalid/future timestamps never block.
 */
export function isPasswordChangeInCooldown(
  lastNotifiedAtMs: number | null | undefined,
  nowMs: number = Date.now(),
  cooldownMs: number = PASSWORD_CHANGED_COOLDOWN_MS,
): boolean {
  if (lastNotifiedAtMs == null || !Number.isFinite(lastNotifiedAtMs)) return false;
  const diff = nowMs - lastNotifiedAtMs;
  return diff >= 0 && diff < cooldownMs;
}

/** Constant-time equality for equal-length UTF-8 byte arrays. Unequal lengths return false. */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

/** SUPABASE_SERVICE_ROLE_KEY with SERVICE_ROLE_KEY fallback. */
export function getServiceRoleKey(): string | null {
  return (
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SERVICE_ROLE_KEY") ??
    null
  );
}

/**
 * Fail closed for cron-triggered functions.
 * Returns a Response on failure, or null when the x-cron-secret header matches CRON_SECRET.
 */
export function requireCronSecret(req: Request): Response | null {
  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
  if (!cronSecret) {
    console.error("CRON_SECRET is not set");
    return new Response(JSON.stringify({ error: "Server misconfigured" }), {
      status: 500,
      headers: { ...corsHeaders(req), "Content-Type": "application/json" },
    });
  }
  const provided = req.headers.get("x-cron-secret") ?? "";
  if (!timingSafeEqual(provided, cronSecret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders(req), "Content-Type": "application/json" },
    });
  }
  return null;
}

/**
 * Fail closed for database-webhook secrets.
 * envName: Deno env key; headerName: request header that carries the secret.
 */
export function requireWebhookSecret(
  req: Request,
  envName: string,
  headerName: string,
): Response | null {
  const secret = Deno.env.get(envName) ?? "";
  if (!secret) {
    console.error(`${envName} is not set`);
    return new Response(JSON.stringify({ error: "Server misconfigured" }), {
      status: 500,
      headers: { ...corsHeaders(req), "Content-Type": "application/json" },
    });
  }
  const provided = (req.headers.get(headerName) ?? "").trim();
  if (!timingSafeEqual(provided, secret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders(req), "Content-Type": "application/json" },
    });
  }
  return null;
}

import { assertEquals } from "jsr:@std/assert@1";
import {
  corsHeaders,
  extractBearerToken,
  isOriginAllowed,
  isPasswordChangeInCooldown,
  PASSWORD_CHANGED_COOLDOWN_MS,
  PRODUCTION_WEB_ORIGIN,
} from "./auth.ts";

function reqWithOrigin(origin: string | null, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (origin !== null) headers.set("Origin", origin);
  return new Request("https://example.supabase.co/functions/v1/test", {
    method: "POST",
    headers,
  });
}

Deno.test("corsHeaders: production web origin is reflected, with Vary", () => {
  const h = corsHeaders(reqWithOrigin(PRODUCTION_WEB_ORIGIN));
  assertEquals(h["Access-Control-Allow-Origin"], "https://watchman-eight.vercel.app");
  assertEquals(h["Vary"], "Origin");
});

Deno.test("corsHeaders: Capacitor origins are reflected", () => {
  for (const origin of ["https://localhost", "capacitor://localhost"]) {
    assertEquals(corsHeaders(reqWithOrigin(origin))["Access-Control-Allow-Origin"], origin, origin);
  }
});

Deno.test("corsHeaders: local dev http localhost / 127.0.0.1 on any port", () => {
  for (const origin of ["http://localhost", "http://localhost:5173", "http://127.0.0.1:4173"]) {
    assertEquals(corsHeaders(reqWithOrigin(origin))["Access-Control-Allow-Origin"], origin, origin);
  }
});

Deno.test("corsHeaders: unlisted origins are never reflected (no wildcard)", () => {
  for (const origin of [
    "https://evil.example.com",
    "http://localhost.evil.com",
    "https://watchman-eight.vercel.app.evil.com",
    "http://evil.com:5173",
    "null",
  ]) {
    const h = corsHeaders(reqWithOrigin(origin));
    assertEquals(h["Access-Control-Allow-Origin"], undefined, origin);
    assertEquals(h["Vary"], "Origin", origin);
  }
});

Deno.test("corsHeaders: absent Origin gets no ACAO but keeps Vary/methods", () => {
  const h = corsHeaders(reqWithOrigin(null));
  assertEquals(h["Access-Control-Allow-Origin"], undefined);
  assertEquals(h["Vary"], "Origin");
  assertEquals(h["Access-Control-Allow-Methods"], "POST, OPTIONS");
  assertEquals(h["Access-Control-Max-Age"], "86400");
});

Deno.test("corsHeaders: extra ALLOWED_ORIGINS entries allowed, '*' extra ignored", () => {
  const staging = "https://staging.example.com";
  assertEquals(
    corsHeaders(reqWithOrigin(staging), { allowedOrigins: [staging] })["Access-Control-Allow-Origin"],
    staging,
  );
  assertEquals(isOriginAllowed(staging, ["*"]), false);
  assertEquals(
    corsHeaders(reqWithOrigin("https://anything.example.com"), { allowedOrigins: ["*"] })[
      "Access-Control-Allow-Origin"
    ],
    undefined,
  );
});

Deno.test("corsHeaders: allow headers cover the headers clients actually send", () => {
  const h = corsHeaders(reqWithOrigin(PRODUCTION_WEB_ORIGIN));
  for (const name of ["authorization", "x-client-info", "apikey", "content-type"]) {
    assertEquals(h["Access-Control-Allow-Headers"].includes(name), true, name);
  }
});

Deno.test("extractBearerToken: parses Bearer token, rejects others", () => {
  const withAuth = (v: string | null) => {
    const headers = new Headers();
    if (v !== null) headers.set("Authorization", v);
    return new Request("https://example.com", { headers });
  };
  assertEquals(extractBearerToken(withAuth("Bearer abc.def.ghi")), "abc.def.ghi");
  assertEquals(extractBearerToken(withAuth("bearer   abc")), "abc");
  assertEquals(extractBearerToken(withAuth(null)), null);
  assertEquals(extractBearerToken(withAuth("Bearer ")), null);
  assertEquals(extractBearerToken(withAuth("Basic abc")), null);
});

Deno.test("isPasswordChangeInCooldown: inside window blocks, outside allows", () => {
  const now = 1_000_000_000;
  assertEquals(isPasswordChangeInCooldown(now, now), true);
  assertEquals(isPasswordChangeInCooldown(now - PASSWORD_CHANGED_COOLDOWN_MS + 1, now), true);
  assertEquals(isPasswordChangeInCooldown(now - PASSWORD_CHANGED_COOLDOWN_MS, now), false);
  assertEquals(isPasswordChangeInCooldown(now - PASSWORD_CHANGED_COOLDOWN_MS - 1, now), false);
  assertEquals(isPasswordChangeInCooldown(null, now), false);
  assertEquals(isPasswordChangeInCooldown(undefined, now), false);
  assertEquals(isPasswordChangeInCooldown(Number.NaN, now), false);
  // Future timestamp (clock skew) must not block forever.
  assertEquals(isPasswordChangeInCooldown(now + 60_000, now), false);
  // Custom cooldown.
  assertEquals(isPasswordChangeInCooldown(now - 10, now, 5), false);
  assertEquals(isPasswordChangeInCooldown(now - 10, now, 1000), true);
});

import { assertEquals } from "jsr:@std/assert@1";
import {
  createGoogleServiceAccountJwt,
  evaluateIntegrityPayload,
  isPlayIntegrityAction,
  nonceMatches,
  resolveIntegrityMode,
  timingSafeStringEqual,
} from "./playIntegrity.ts";

const NOW = 1_800_000_000_000;
const PKG = "za.co.africuz.watchman";

function validPayload(overrides: {
  requestPackageName?: string;
  nonce?: string;
  timestampMillis?: number;
  appRecognitionVerdict?: string;
  deviceRecognitionVerdict?: string[];
  packageName?: string;
} = {}) {
  return {
    tokenPayloadExternal: {
      requestDetails: {
        requestPackageName: overrides.requestPackageName ?? PKG,
        nonce: overrides.nonce ?? "nonce-abc-123",
        timestampMillis: overrides.timestampMillis ?? NOW,
      },
      appIntegrity: {
        appRecognitionVerdict: overrides.appRecognitionVerdict ?? "PLAY_RECOGNIZED",
        packageName: overrides.packageName ?? PKG,
      },
      deviceIntegrity: {
        deviceRecognitionVerdict: overrides.deviceRecognitionVerdict ?? ["MEETS_DEVICE_INTEGRITY"],
      },
      accountIntegrity: { appLicensingVerdict: "LICENSED" },
    },
  };
}

const opts = { expectedPackageName: PKG, expectedNonce: "nonce-abc-123", nowMs: NOW };

Deno.test("valid verdicts pass (MEETS_DEVICE_INTEGRITY and MEETS_STRONG_INTEGRITY)", () => {
  const r = evaluateIntegrityPayload(validPayload(), opts);
  assertEquals(r.passed, true);
  assertEquals(r.reason, "ok");
  assertEquals(r.appVerdict, "PLAY_RECOGNIZED");
  assertEquals(r.deviceVerdicts, ["MEETS_DEVICE_INTEGRITY"]);
  assertEquals(r.accountVerdict, "LICENSED");
  assertEquals(r.packageName, PKG);

  const strong = evaluateIntegrityPayload(
    validPayload({ deviceRecognitionVerdict: ["MEETS_STRONG_INTEGRITY"] }),
    opts,
  );
  assertEquals(strong.passed, true);

  // Bare token payload (no tokenPayloadExternal wrapper) also works.
  const bare = validPayload() as unknown as { tokenPayloadExternal: unknown };
  assertEquals(evaluateIntegrityPayload(bare.tokenPayloadExternal, opts).passed, true);
});

Deno.test("tampered app (UNRECOGNIZED_VERSION) fails as play_not_recognized", () => {
  const r = evaluateIntegrityPayload(
    validPayload({ appRecognitionVerdict: "UNRECOGNIZED_VERSION" }),
    opts,
  );
  assertEquals(r.passed, false);
  assertEquals(r.reason, "play_not_recognized");
});

Deno.test("rooted/emulator device without MEETS_DEVICE_INTEGRITY fails", () => {
  for (const verdicts of [[], ["MEETS_BASIC_INTEGRITY"], ["UNKNOWN"]]) {
    const r = evaluateIntegrityPayload(validPayload({ deviceRecognitionVerdict: verdicts }), opts);
    assertEquals(r.passed, false);
    assertEquals(r.reason, "device_integrity_failed");
  }
});

Deno.test("wrong package name fails as package_mismatch", () => {
  const r = evaluateIntegrityPayload(validPayload({ requestPackageName: "com.evil.app" }), opts);
  assertEquals(r.passed, false);
  assertEquals(r.reason, "package_mismatch");
});

Deno.test("nonce mismatch fails (and exact/padding variants match)", () => {
  const r = evaluateIntegrityPayload(validPayload({ nonce: "other-nonce" }), opts);
  assertEquals(r.passed, false);
  assertEquals(r.reason, "nonce_mismatch");
  assertEquals(nonceMatches("YWJjZA==", "YWJjZA"), true);
  assertEquals(nonceMatches("YWJjZA", "YWJjZA=="), true);
  assertEquals(nonceMatches("YWJjZA", "YWJjZGVm"), false);
  assertEquals(nonceMatches(undefined, "x"), false);
});

Deno.test("expired and future-skewed tokens fail as token_expired", () => {
  const stale = evaluateIntegrityPayload(
    validPayload({ timestampMillis: NOW - 5 * 60 * 1000 - 1 }),
    opts,
  );
  assertEquals(stale.reason, "token_expired");
  const future = evaluateIntegrityPayload(
    validPayload({ timestampMillis: NOW + 61_000 }),
    opts,
  );
  assertEquals(future.reason, "token_expired");
  // Within the 60s future-skew allowance passes.
  assertEquals(evaluateIntegrityPayload(validPayload({ timestampMillis: NOW + 30_000 }), opts).passed, true);
  // Malformed payloads degrade to decode_error, never throw.
  assertEquals(evaluateIntegrityPayload(null, opts).reason, "decode_error");
  assertEquals(evaluateIntegrityPayload({}, opts).reason, "decode_error");
  assertEquals(evaluateIntegrityPayload(validPayload({ timestampMillis: NaN }), opts).reason, "decode_error");
});

Deno.test("resolveIntegrityMode only enforces on explicit 'enforce'", () => {
  assertEquals(resolveIntegrityMode("enforce"), "enforce");
  assertEquals(resolveIntegrityMode(" Enforce "), "enforce");
  for (const v of ["log_only", "", null, undefined, "true", "1", "enforced"]) {
    assertEquals(resolveIntegrityMode(v), "log_only", String(v));
  }
});

Deno.test("timingSafeStringEqual + action allowlist", () => {
  assertEquals(timingSafeStringEqual("abc", "abc"), true);
  assertEquals(timingSafeStringEqual("abc", "abd"), false);
  assertEquals(timingSafeStringEqual("abc", "abcd"), false);
  for (const a of ["session", "sos", "signup", "manual"]) assertEquals(isPlayIntegrityAction(a), true, a);
  for (const a of ["", "login", null, 42, undefined]) assertEquals(isPlayIntegrityAction(a), false, String(a));
});

function pemFromDer(der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

function base64UrlDecodeJson(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

Deno.test("createGoogleServiceAccountJwt signs RS256 verifiable by the public key", async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  const nowSec = 1_800_000_000;
  const jwt = await createGoogleServiceAccountJwt(
    {
      client_email: "play-integrity@demo.iam.gserviceaccount.com",
      // Literal \n sequences (as stored in Supabase secrets) must be handled.
      private_key: pemFromDer(pkcs8).replace(/\n/g, "\\n"),
    },
    "https://www.googleapis.com/auth/playintegrity",
    nowSec,
  );

  const [headerSeg, claimsSeg, sigSeg] = jwt.split(".");
  assertEquals(base64UrlDecodeJson(headerSeg!), { alg: "RS256", typ: "JWT" });
  const claims = base64UrlDecodeJson(claimsSeg!);
  assertEquals(claims.iss, "play-integrity@demo.iam.gserviceaccount.com");
  assertEquals(claims.aud, "https://oauth2.googleapis.com/token");
  assertEquals(claims.scope, "https://www.googleapis.com/auth/playintegrity");
  assertEquals(claims.iat, nowSec);
  assertEquals(claims.exp, nowSec + 3600);

  const sigBytes = Uint8Array.from(
    atob(sigSeg!.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (sigSeg!.length % 4)) % 4)),
    (c) => c.charCodeAt(0),
  );
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    keyPair.publicKey,
    sigBytes as BufferSource,
    new TextEncoder().encode(`${headerSeg}.${claimsSeg}`),
  );
  assertEquals(verified, true);

  let threw = false;
  try {
    await createGoogleServiceAccountJwt({ client_email: "", private_key: "x" }, "s", nowSec);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

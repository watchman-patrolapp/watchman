import { test } from "node:test";
import assert from "node:assert/strict";
import {
    SESSION_ATTESTED_KEY,
    attestPlayIntegrity,
    generatePlayIntegrityNonce,
    isAndroidNativePlatform,
    isPlayIntegrityAction,
    resetPlayIntegritySessionGuardForTests,
    resolveCloudProjectNumber,
    shouldRunAttestation,
} from "../playIntegrity.js";

const androidCapacitor = {
    isNativePlatform: () => true,
    getPlatform: () => "android",
};
const webCapacitor = {
    isNativePlatform: () => false,
    getPlatform: () => "web",
};

function memoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
    };
}

function decodeBase64Url(value) {
    return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

test("platform gate: only native Android attests", () => {
    assert.equal(isAndroidNativePlatform(androidCapacitor), true);
    assert.equal(isAndroidNativePlatform(webCapacitor), false);
    assert.equal(isAndroidNativePlatform({ isNativePlatform: () => true, getPlatform: () => "ios" }), false);
    assert.equal(isAndroidNativePlatform(null), false);
});

test("nonce is Base64URL, >= 16 decoded bytes, and binds user/action/time", () => {
    const nonce = generatePlayIntegrityNonce({
        userId: "user-1",
        action: "sos",
        nowMs: 1_800_000_000_123,
        randomBytes: new Uint8Array(32).fill(7),
    });
    assert.match(nonce, /^[A-Za-z0-9_-]+$/);
    const decoded = decodeBase64Url(nonce);
    assert.ok(decoded.length >= 16);
    assert.ok(decoded.subarray(32).toString("utf8").includes("user-1|sos|1800000000123"));
    assert.throws(() => generatePlayIntegrityNonce({ randomBytes: new Uint8Array(4) }));
});

test("cloud project number parsing", () => {
    assert.equal(resolveCloudProjectNumber("123456789"), 123456789);
    assert.equal(resolveCloudProjectNumber(42), 42);
    assert.equal(resolveCloudProjectNumber(""), null);
    assert.equal(resolveCloudProjectNumber("abc"), null);
    assert.equal(resolveCloudProjectNumber(null), null);
    assert.equal(resolveCloudProjectNumber("0"), null);
});

test("session throttle: once per session, other actions always run", () => {
    assert.equal(shouldRunAttestation("session", {}), true);
    assert.equal(shouldRunAttestation("session", { alreadyAttested: true }), false);
    assert.equal(shouldRunAttestation("session", { storageFlag: true }), false);
    assert.equal(shouldRunAttestation("sos", { alreadyAttested: true }), true);
    assert.equal(shouldRunAttestation("manual", { storageFlag: true }), true);
});

test("action allowlist", () => {
    for (const a of ["session", "sos", "signup", "manual"]) assert.equal(isPlayIntegrityAction(a), true, a);
    for (const a of ["", "login", null, 42]) assert.equal(isPlayIntegrityAction(a), false, String(a));
});

test("no-op on web", async () => {
    resetPlayIntegritySessionGuardForTests();
    let called = false;
    const result = await attestPlayIntegrity("session", {
        capacitor: webCapacitor,
        plugin: { requestIntegrityToken: async () => { called = true; return { token: "t" }; } },
        invoke: async () => { called = true; return { data: {}, error: null }; },
        storage: memoryStorage(),
    });
    assert.deepEqual(result, { ok: true, skipped: true, reason: "not_android_native" });
    assert.equal(called, false);
});

test("Android happy path sends token+nonce+action and throttles the second session check", async () => {
    resetPlayIntegritySessionGuardForTests();
    const storage = memoryStorage();
    const seen = [];
    const deps = {
        capacitor: androidCapacitor,
        userId: "user-9",
        randomBytes: new Uint8Array(32).fill(3),
        storage,
        plugin: {
            requestIntegrityToken: async (args) => {
                seen.push(["plugin", args]);
                return { token: "integrity-token" };
            },
        },
        invoke: async (body) => {
            seen.push(["invoke", body]);
            return { data: { ok: true, passed: true, mode: "log_only" }, error: null };
        },
    };
    const first = await attestPlayIntegrity("session", deps);
    assert.equal(first.ok, true);
    assert.equal(first.skipped, false);
    assert.equal(seen[0][1].nonce.length > 16, true);
    assert.equal(seen[1][1].integrityToken, "integrity-token");
    assert.equal(seen[1][1].action, "session");
    assert.equal(storage.getItem(SESSION_ATTESTED_KEY), "1");

    const second = await attestPlayIntegrity("session", deps);
    assert.deepEqual(second, { ok: true, skipped: true, reason: "already_attested" });
    assert.equal(seen.length, 2);

    // Non-session actions still run.
    const sos = await attestPlayIntegrity("sos", deps);
    assert.equal(sos.skipped, false);
});

test("Play/network failures never throw and never block", async () => {
    resetPlayIntegritySessionGuardForTests();
    const failing = await attestPlayIntegrity("session", {
        capacitor: androidCapacitor,
        storage: memoryStorage(),
        plugin: { requestIntegrityToken: async () => { throw new Error("play services unavailable"); } },
        invoke: async () => ({ data: null, error: null }),
    });
    assert.deepEqual(failing, { ok: true, skipped: true, reason: "attestation_failed" });

    resetPlayIntegritySessionGuardForTests();
    const invokeError = await attestPlayIntegrity("session", {
        capacitor: androidCapacitor,
        storage: memoryStorage(),
        randomBytes: new Uint8Array(32).fill(1),
        plugin: { requestIntegrityToken: async () => ({ token: "tok" }) },
        invoke: async () => ({ data: null, error: new Error("network") }),
    });
    assert.equal(invokeError.ok, true);
    assert.equal(invokeError.skipped, true);
    assert.equal(invokeError.reason, "invoke_error");
});

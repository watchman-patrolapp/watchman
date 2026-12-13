import { test } from "node:test";
import assert from "node:assert/strict";
import { CURRENT_RELEASE } from "../releaseNotes.js";
import {
  WHATS_NEW_SEEN_KEY,
  getSeenWhatsNewVersion,
  isWhatsNewBlockedPath,
  markWhatsNewSeen,
  normalizeVersion,
  resolveEffectiveVersion,
  shouldShowWhatsNew,
} from "../whatsNew.js";

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

const base = {
  isAuthenticated: true,
  pathname: "/dashboard",
  effectiveVersion: "1.0.14",
  releaseVersion: "1.0.14",
  seenVersion: "",
  termsPending: false,
};

test("release notes carry the current highlights in a simple schema", () => {
  assert.equal(CURRENT_RELEASE.version, "1.0.14");
  assert.ok(CURRENT_RELEASE.highlights.length >= 3 && CURRENT_RELEASE.highlights.length <= 4);
  for (const h of CURRENT_RELEASE.highlights) {
    assert.ok(h.id && h.title && h.subtitle && h.icon, JSON.stringify(h));
  }
  const ids = CURRENT_RELEASE.highlights.map((h) => h.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("normalizeVersion trims, strips a leading v, and rejects junk", () => {
  assert.equal(normalizeVersion(" 1.0.14 "), "1.0.14");
  assert.equal(normalizeVersion("v1.0.14"), "1.0.14");
  for (const bad of ["", null, undefined, "<b>1.0</b>", "a/b", {}, "x".repeat(41)]) {
    assert.equal(normalizeVersion(bad), "", String(bad));
  }
});

test("resolveEffectiveVersion prefers the installed version, falls back to bundled notes", () => {
  assert.equal(resolveEffectiveVersion({ infoVersion: "1.0.13", fallbackVersion: "1.0.14" }), "1.0.13");
  assert.equal(resolveEffectiveVersion({ infoVersion: "", fallbackVersion: "1.0.14" }), "1.0.14");
  assert.equal(resolveEffectiveVersion({ infoVersion: null, fallbackVersion: undefined }), "");
  assert.equal(resolveEffectiveVersion({}), "");
});

test("shouldShowWhatsNew: once per version for signed-in users", () => {
  assert.equal(shouldShowWhatsNew(base), true);
  assert.equal(shouldShowWhatsNew({ ...base, seenVersion: "1.0.14" }), false);
  assert.equal(shouldShowWhatsNew({ ...base, seenVersion: "1.0.13" }), true);
  assert.equal(shouldShowWhatsNew({ ...base, isAuthenticated: false }), false);
  assert.equal(shouldShowWhatsNew({ ...base, termsPending: true }), false);
  // Older installed APK never sees newer bundled notes, and vice versa.
  assert.equal(shouldShowWhatsNew({ ...base, effectiveVersion: "1.0.13" }), false);
  assert.equal(shouldShowWhatsNew({ ...base, effectiveVersion: "1.0.15" }), false);
  assert.equal(shouldShowWhatsNew({ ...base, effectiveVersion: "" }), false);
});

test("shouldShowWhatsNew never blocks login or SOS flows", () => {
  for (const pathname of ["/", "/login", "/register", "/forgot-password", "/update-password", "/sos", "/resident/sos", "/security/sos"]) {
    assert.equal(isWhatsNewBlockedPath(pathname), true, pathname);
    assert.equal(shouldShowWhatsNew({ ...base, pathname }), false, pathname);
  }
  assert.equal(shouldShowWhatsNew({ ...base, pathname: "/chat?room=abc" }), true);
});

test("seen-version persistence round-trips and survives storage edge cases", () => {
  const storage = fakeStorage();
  assert.equal(getSeenWhatsNewVersion(storage), "");
  assert.equal(markWhatsNewSeen("1.0.14", storage), true);
  assert.equal(storage.getItem(WHATS_NEW_SEEN_KEY), "1.0.14");
  assert.equal(getSeenWhatsNewVersion(storage), "1.0.14");

  // Throwing storage (private mode, quota) degrades to "not seen", never throws.
  const hostile = {
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
  };
  assert.equal(getSeenWhatsNewVersion(hostile), "");
  assert.equal(markWhatsNewSeen("1.0.14", hostile), false);

  // Garbage stored values are ignored by normalization.
  assert.equal(getSeenWhatsNewVersion(fakeStorage({ [WHATS_NEW_SEEN_KEY]: "<script>" })), "");
  // Invalid versions are never persisted.
  assert.equal(markWhatsNewSeen("", storage), false);
  assert.equal(markWhatsNewSeen(null, storage), false);
  // Null storage is a no-op, not a crash.
  assert.equal(getSeenWhatsNewVersion(null), "");
  assert.equal(markWhatsNewSeen("1.0.14", null), false);
});

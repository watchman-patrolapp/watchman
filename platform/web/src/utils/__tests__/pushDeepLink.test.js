import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLAY_STORE_URL,
  PUSH_FALLBACK_PATH,
  resolvePushDeepLink,
  resolveStoreUrl,
  sanitizeInternalPath,
} from "../pushDeepLink.js";

test("notify-chat-message: SOS street alert routes to /sos, ops chat to /chat", () => {
  assert.deepEqual(
    resolvePushDeepLink({ url: "/sos", tag: "sos_street", senderId: "u1", visibility: "patrol", isCritical: "true", messageId: "m1" }),
    { kind: "route", path: "/sos", storeUrl: null }
  );
  assert.deepEqual(
    resolvePushDeepLink({ url: "/chat", tag: "emergency_chat", senderId: "u1", isCritical: "false", messageId: "m2" }),
    { kind: "route", path: "/chat", storeUrl: null }
  );
  // Room id is carried into the chat deep link when present and well-formed.
  assert.equal(
    resolvePushDeepLink({ url: "/chat", tag: "emergency_chat", roomId: "room-1" }).path,
    "/chat?room=room-1"
  );
  // Critical flag alone (tag missing in older payloads) still lands on SOS.
  assert.equal(resolvePushDeepLink({ isCritical: "true", url: "/chat" }).path, "/sos");
});

test("notify-incident-status: routes to resident activity with the incident id", () => {
  assert.equal(
    resolvePushDeepLink({ url: "/resident/activity", incidentId: "inc-9", status: "approved" }).path,
    "/resident/activity?incidentId=inc-9"
  );
  assert.equal(resolvePushDeepLink({ url: "/resident/activity" }).path, "/resident/activity");
  assert.equal(resolvePushDeepLink({ tag: "incident_status" }).path, "/resident/activity");
});

test("notify-resident-event: vouch, membership, broadcast and wishlist tags", () => {
  assert.equal(resolvePushDeepLink({ url: "/profile", tag: "vouch" }).path, "/profile");
  assert.equal(resolvePushDeepLink({ url: "/profile", tag: "membership" }).path, "/profile");
  assert.equal(resolvePushDeepLink({ url: "/resident", tag: "broadcast" }).path, "/resident");
  assert.equal(
    resolvePushDeepLink({ url: "/admin/needs?tab=offers", tag: "wishlist" }).path,
    "/admin/needs?tab=offers"
  );
});

test("notify-app-update: type/tag app_update resolves to the Play Store", () => {
  const byType = resolvePushDeepLink({
    type: "app_update",
    version_code: "17",
    version_name: "1.0.15",
    store_url: PLAY_STORE_URL,
    url: PLAY_STORE_URL,
    tag: "app_update",
  });
  assert.deepEqual(byType, { kind: "play-store", path: null, storeUrl: PLAY_STORE_URL });

  const byTagOnly = resolvePushDeepLink({ tag: "app_update" });
  assert.equal(byTagOnly.kind, "play-store");
  assert.equal(byTagOnly.storeUrl, PLAY_STORE_URL);

  // A non-https store_url is never honored.
  assert.equal(
    resolvePushDeepLink({ type: "app_update", store_url: "http://evil.example/x" }).storeUrl,
    PLAY_STORE_URL
  );
  assert.equal(resolveStoreUrl({ store_url: "https://play.google.com/store/apps/details?id=x" }), "https://play.google.com/store/apps/details?id=x");
  assert.equal(resolveStoreUrl(null), PLAY_STORE_URL);
});

test("unknown and malformed payloads fall back safely", () => {
  for (const data of [null, undefined, {}, [], "nope", 42, { tag: "mystery" }, { url: "https://evil.example/phish" }, { url: "//evil.example" }, { url: "javascript:alert(1)" }]) {
    const target = resolvePushDeepLink(data);
    assert.equal(target.kind, "fallback", JSON.stringify(data));
    assert.equal(target.path, PUSH_FALLBACK_PATH);
  }
});

test("malformed ids are dropped instead of interpolated into routes", () => {
  assert.equal(
    resolvePushDeepLink({ tag: "emergency_chat", roomId: "../../etc" }).path,
    "/chat"
  );
  assert.equal(
    resolvePushDeepLink({ incidentId: "a b/c?x=1", url: "/resident/activity" }).path,
    "/resident/activity"
  );
  assert.equal(resolvePushDeepLink({ incidentId: "a b/c?x=1" }).kind, "fallback");
  assert.equal(resolvePushDeepLink({ url: "/chat", room_id: "ok_room-1" }).path, "/chat?room=ok_room-1");
});

test("sanitizeInternalPath only accepts known same-app paths", () => {
  assert.equal(sanitizeInternalPath("/chat?room=r1"), "/chat?room=r1");
  assert.equal(sanitizeInternalPath("/admin/needs?tab=offers"), "/admin/needs?tab=offers");
  for (const bad of ["", "chat", "//evil.example", "https://evil.example/chat", "/\\evil", "/unknown/route", "/chat\n.evil", null, 7]) {
    assert.equal(sanitizeInternalPath(bad), "", String(bad));
  }
});

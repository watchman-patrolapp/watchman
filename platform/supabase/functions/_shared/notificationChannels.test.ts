import { assertEquals } from "jsr:@std/assert@1";
import {
  channelIdForChatMessage,
  channelIdForNotificationKind,
  CHAT_CHANNEL_ID,
  GENERAL_CHANNEL_ID,
  SOS_CHANNEL_ID,
} from "./notificationChannels.ts";
import { buildAppUpdateMessage } from "./appUpdateNotify.ts";

Deno.test("channels: ids match the native Android NotificationChannels.kt", () => {
  assertEquals(SOS_CHANNEL_ID, "watchman_sos");
  assertEquals(CHAT_CHANNEL_ID, "watchman_chat");
  assertEquals(GENERAL_CHANNEL_ID, "watchman_general");
});

Deno.test("chat: critical (trusted is_critical) routes to SOS, regular chat to chat channel", () => {
  assertEquals(channelIdForChatMessage({ isCritical: true }), SOS_CHANNEL_ID);
  assertEquals(channelIdForChatMessage({ isCritical: false }), CHAT_CHANNEL_ID);
  assertEquals(channelIdForChatMessage({}), CHAT_CHANNEL_ID);
  // Explicit urgent flag escalates even without is_critical.
  assertEquals(channelIdForChatMessage({ urgent: true }), SOS_CHANNEL_ID);
  // Lookalikes never escalate.
  assertEquals(
    channelIdForChatMessage({ isCritical: "true" as unknown as boolean }),
    CHAT_CHANNEL_ID,
  );
});

Deno.test("kinds: sos/emergency/panic/urgent route to SOS (HIGH-priority urgent alerts)", () => {
  for (const kind of ["sos", "SOS", "sos_street", "emergency", "emergency_chat", "panic", "urgent", "urgent_alert"]) {
    assertEquals(channelIdForNotificationKind(kind), SOS_CHANNEL_ID, kind);
  }
});

Deno.test("kinds: chat routes to chat channel", () => {
  assertEquals(channelIdForNotificationKind("chat"), CHAT_CHANNEL_ID);
});

Deno.test("kinds: incident status, resident events and notices route to general", () => {
  for (const kind of [
    "incident_status",
    "vouch",
    "broadcast",
    "membership",
    "wishlist_offer",
    "wishlist",
    "app_update",
    "password_changed",
    "resident_event",
    "",
    null,
    undefined,
  ]) {
    assertEquals(channelIdForNotificationKind(kind), GENERAL_CHANNEL_ID, String(kind));
  }
});

Deno.test("kinds: substrings inside other words do not escalate", () => {
  // 'sos'/'panic' as part of a larger unrelated word stays general.
  assertEquals(channelIdForNotificationKind("absoslutely"), GENERAL_CHANNEL_ID);
});

Deno.test("app update payload: android notification carries watchman_general, data untouched", () => {
  const msg = buildAppUpdateMessage({
    token: "tok",
    title: "Watchman 1.0.15 is available",
    body: "Tap to update.",
    targetVersionCode: 17,
    versionName: "1.0.15",
  });
  assertEquals(msg.message.android.notification.channel_id, GENERAL_CHANNEL_ID);
  assertEquals(msg.message.android.priority, "HIGH");
  assertEquals(msg.message.data.tag, "app_update");
  assertEquals(msg.message.data.url, "https://play.google.com/store/apps/details?id=za.co.africuz.watchman");
});

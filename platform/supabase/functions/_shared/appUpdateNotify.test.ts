import { assertEquals } from "jsr:@std/assert@1";
import {
  buildAppUpdateMessage,
  chunkArray,
  COOLDOWN_MS,
  isGlobalOrPlatformStaff,
  isInCooldown,
  PLAY_STORE_URL,
  parseNotifyAppUpdateInput,
  selectAppUpdateRecipients,
} from "./appUpdateNotify.ts";

Deno.test("auth: global app staff and platform staff pass, everyone else fails", () => {
  assertEquals(isGlobalOrPlatformStaff({ role: "admin" }), true);
  assertEquals(isGlobalOrPlatformStaff({ role: "technical_support" }), true);
  assertEquals(isGlobalOrPlatformStaff({ role: "Admin" }), true);
  assertEquals(isGlobalOrPlatformStaff({ platform_role: "platform_owner" }), true);
  assertEquals(isGlobalOrPlatformStaff({ platform_role: "platform_ops" }), true);
  assertEquals(isGlobalOrPlatformStaff({ role: "nw_admin", platform_role: "platform_support" }), true);
  assertEquals(isGlobalOrPlatformStaff({ role: "nw_admin" }), false);
  assertEquals(isGlobalOrPlatformStaff({ role: "patroller", platform_role: "none" }), false);
  assertEquals(isGlobalOrPlatformStaff({ role: "security_admin" }), false);
  assertEquals(isGlobalOrPlatformStaff(null), false);
  assertEquals(isGlobalOrPlatformStaff(undefined), false);
  assertEquals(isGlobalOrPlatformStaff({}), false);
});

Deno.test("input: defaults to dryRun true and outdated_only, fills title/body", () => {
  const parsed = parseNotifyAppUpdateInput({ targetVersionCode: 16, versionName: "1.0.14" });
  assertEquals(parsed.ok, true);
  if (!parsed.ok) return;
  assertEquals(parsed.input.dryRun, true);
  assertEquals(parsed.input.targetMode, "outdated_only");
  assertEquals(parsed.input.title, "Watchman 1.0.14 is available");
  assertEquals(parsed.input.force, false);
});

Deno.test("input: explicit dryRun false and all_android pass through", () => {
  const parsed = parseNotifyAppUpdateInput({
    targetVersionCode: "17",
    versionName: "1.1.0",
    title: "Big update",
    body: "Faster patrols.",
    targetMode: "all_android",
    dryRun: false,
    force: true,
  });
  assertEquals(parsed.ok, true);
  if (!parsed.ok) return;
  assertEquals(parsed.input, {
    targetVersionCode: 17,
    versionName: "1.1.0",
    title: "Big update",
    body: "Faster patrols.",
    targetMode: "all_android",
    dryRun: false,
    force: true,
  });
});

Deno.test("input: rejects bad version code, name, body length and mode", () => {
  for (const code of [0, -1, 1.5, "abc", null, undefined]) {
    assertEquals(parseNotifyAppUpdateInput({ targetVersionCode: code, versionName: "1.0.0" }).ok, false);
  }
  assertEquals(parseNotifyAppUpdateInput({ targetVersionCode: 16 }).ok, false);
  assertEquals(parseNotifyAppUpdateInput({ targetVersionCode: 16, versionName: "x".repeat(41) }).ok, false);
  assertEquals(
    parseNotifyAppUpdateInput({ targetVersionCode: 16, versionName: "1.0.0", body: "y".repeat(201) }).ok,
    false,
  );
  assertEquals(
    parseNotifyAppUpdateInput({ targetVersionCode: 16, versionName: "1.0.0", targetMode: "everyone" }).ok,
    false,
  );
  assertEquals(parseNotifyAppUpdateInput(null).ok, false);
});

Deno.test("targeting: outdated_only keeps older/unknown, skips up-to-date, dedupes, Android only", () => {
  const tokens = [
    { token: "a1", user_id: "u-old", platform: "android" },
    { token: "a1", user_id: "u-old", platform: "android" },
    { token: "a2", user_id: "u-new", platform: "android" },
    { token: "a3", user_id: "u-unknown", platform: "android" },
    { token: "a4", user_id: "u-nullcode", platform: "android" },
    { token: "w1", user_id: "u-old", platform: "web" },
    { token: "i1", user_id: "u-old", platform: "ios" },
    { token: "", user_id: "u-old", platform: "android" },
  ];
  const versions = [
    { user_id: "u-old", platform: "android", app_version_code: 12 },
    { user_id: "u-new", platform: "android", app_version_code: 16 },
    { user_id: "u-nullcode", platform: "android", app_version_code: null },
    { user_id: "u-old", platform: "ios", app_version_code: 99 },
  ];
  const sel = selectAppUpdateRecipients({ tokens, versions, targetMode: "outdated_only", targetVersionCode: 16 });
  assertEquals(sel.tokens, ["a1", "a3", "a4"]);
  assertEquals(sel.recipientUserIds.sort(), ["u-nullcode", "u-old", "u-unknown"]);
  assertEquals(sel.skippedTokenCount, 1);
});

Deno.test("targeting: all_android keeps every Android token regardless of version", () => {
  const sel = selectAppUpdateRecipients({
    tokens: [
      { token: "a1", user_id: "u1", platform: "android" },
      { token: "a2", user_id: "u2", platform: "android" },
    ],
    versions: [{ user_id: "u1", platform: "android", app_version_code: 16 }],
    targetMode: "all_android",
    targetVersionCode: 16,
  });
  assertEquals(sel.tokens, ["a1", "a2"]);
  assertEquals(sel.skippedTokenCount, 0);
});

Deno.test("payload: app_update data carries version and Play Store URL", () => {
  const msg = buildAppUpdateMessage({
    token: "tok",
    title: "Watchman 1.0.14 is available",
    body: "Tap to update.",
    targetVersionCode: 16,
    versionName: "1.0.14",
  });
  assertEquals(msg.message.data, {
    type: "app_update",
    version_code: "16",
    version_name: "1.0.14",
    store_url: PLAY_STORE_URL,
    url: PLAY_STORE_URL,
    tag: "app_update",
  });
  assertEquals(msg.message.notification.title, "Watchman 1.0.14 is available");
});

Deno.test("cooldown: same version within 1h blocks, older/other versions do not", () => {
  const now = Date.parse("2026-12-12T20:00:00Z");
  const recent = [{ target_version_code: 16, created_at: new Date(now - COOLDOWN_MS / 2).toISOString() }];
  assertEquals(isInCooldown(recent, 16, now), true);
  assertEquals(isInCooldown(recent, 17, now), false);
  const old = [{ target_version_code: 16, created_at: new Date(now - COOLDOWN_MS - 1).toISOString() }];
  assertEquals(isInCooldown(old, 16, now), false);
  assertEquals(isInCooldown([], 16, now), false);
});

Deno.test("chunking splits into batch sizes", () => {
  assertEquals(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

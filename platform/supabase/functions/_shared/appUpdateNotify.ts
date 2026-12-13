/**
 * Pure helpers for the notify-app-update Edge Function.
 * Kept free of Deno / network APIs so they can be unit-tested directly.
 */

export const PLAY_STORE_URL =
  "https://play.google.com/store/apps/details?id=za.co.africuz.watchman";

import { GENERAL_CHANNEL_ID } from "./notificationChannels.ts";

export const APP_UPDATE_PUSH_TAG = "app_update";
export const COOLDOWN_MS = 60 * 60 * 1000;
export const MAX_BODY_CHARS = 200;
export const MAX_TITLE_CHARS = 120;

export type AppUpdateTargetMode = "outdated_only" | "all_android";

export interface NotifyAppUpdateInput {
  targetVersionCode: number;
  versionName: string;
  title: string;
  body: string;
  targetMode: AppUpdateTargetMode;
  dryRun: boolean;
  force: boolean;
}

export type ParsedInput =
  | { ok: true; input: NotifyAppUpdateInput }
  | { ok: false; error: string };

function normalizeRole(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/-/g, "_");
}

/**
 * Mirrors is_global_app_staff() (users.role in admin/technical_support) and
 * is_platform_staff() (users.platform_role in platform_owner/ops/support).
 * The Edge Function runs as service_role, so auth.uid() inside those SQL
 * helpers is not the caller — the caller row is checked here instead.
 */
export function isGlobalOrPlatformStaff(row: Record<string, unknown> | null | undefined): boolean {
  if (!row) return false;
  const role = normalizeRole(row.role);
  if (role === "admin" || role === "technical_support") return true;
  const platformRole = normalizeRole(row.platform_role);
  return (
    platformRole === "platform_owner" ||
    platformRole === "platform_ops" ||
    platformRole === "platform_support"
  );
}

export function parseNotifyAppUpdateInput(body: Record<string, unknown> | null | undefined): ParsedInput {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid JSON body" };

  const rawCode = body.targetVersionCode;
  const targetVersionCode =
    typeof rawCode === "number" ? rawCode : typeof rawCode === "string" ? Number(rawCode) : NaN;
  if (!Number.isInteger(targetVersionCode) || targetVersionCode < 1 || targetVersionCode > 2100000000) {
    return { ok: false, error: "targetVersionCode must be a positive integer" };
  }

  const versionName = String(body.versionName ?? "").trim();
  if (!versionName || versionName.length > 40 || !/^[0-9A-Za-z._+ -]+$/.test(versionName)) {
    return { ok: false, error: "versionName is required (max 40 chars)" };
  }

  const titleRaw = String(body.title ?? "").trim();
  if (titleRaw.length > MAX_TITLE_CHARS) {
    return { ok: false, error: `title must be at most ${MAX_TITLE_CHARS} characters` };
  }
  const title = titleRaw || `Watchman ${versionName} is available`;

  const bodyText = String(body.body ?? "").trim();
  if (bodyText.length > MAX_BODY_CHARS) {
    return { ok: false, error: `body must be at most ${MAX_BODY_CHARS} characters` };
  }
  const notes = bodyText || "Tap to open Google Play and update to the latest version.";

  const modeRaw = String(body.targetMode ?? "outdated_only").trim();
  if (modeRaw !== "outdated_only" && modeRaw !== "all_android") {
    return { ok: false, error: "targetMode must be outdated_only or all_android" };
  }

  // Safe by default: only an explicit `false` sends live pushes.
  const dryRun = body.dryRun !== false;
  const force = body.force === true;

  return {
    ok: true,
    input: { targetVersionCode, versionName, title, body: notes, targetMode: modeRaw, dryRun, force },
  };
}

export interface PushTokenRow {
  token?: unknown;
  user_id?: unknown;
  platform?: unknown;
}

export interface AppVersionRow {
  user_id?: unknown;
  platform?: unknown;
  app_version_code?: unknown;
}

export interface SelectedRecipients {
  /** Deduped Android FCM tokens to send to. */
  tokens: string[];
  /** Distinct users behind those tokens. */
  recipientUserIds: string[];
  /** Android tokens skipped by version targeting (already up to date). */
  skippedTokenCount: number;
}

/**
 * Select Android push tokens for an update push.
 * outdated_only: latest recorded Android version code < target, or no
 * recorded version / code yet. all_android: every Android token.
 * Non-Android tokens (web/ios) are never selected; duplicate tokens collapse.
 */
export function selectAppUpdateRecipients(args: {
  tokens: PushTokenRow[];
  versions: AppVersionRow[];
  targetMode: AppUpdateTargetMode;
  targetVersionCode: number;
}): SelectedRecipients {
  const latestCodeByUser = new Map<string, number | null>();
  for (const v of args.versions ?? []) {
    if (String(v?.platform ?? "").trim().toLowerCase() !== "android") continue;
    const uid = String(v?.user_id ?? "").trim();
    if (!uid) continue;
    const code = Number(v?.app_version_code);
    latestCodeByUser.set(uid, Number.isInteger(code) && code > 0 ? code : null);
  }

  const seenTokens = new Set<string>();
  const tokens: string[] = [];
  const userIds = new Set<string>();
  let skippedTokenCount = 0;

  for (const row of args.tokens ?? []) {
    const token = String(row?.token ?? "").trim();
    if (!token || seenTokens.has(token)) continue;
    if (String(row?.platform ?? "").trim().toLowerCase() !== "android") continue;
    seenTokens.add(token);
    const uid = String(row?.user_id ?? "").trim();
    if (args.targetMode === "outdated_only" && uid) {
      const recorded = latestCodeByUser.has(uid) ? latestCodeByUser.get(uid) : undefined;
      const upToDate = recorded != null && recorded >= args.targetVersionCode;
      if (upToDate) {
        skippedTokenCount += 1;
        continue;
      }
    }
    tokens.push(token);
    if (uid) userIds.add(uid);
  }

  return { tokens, recipientUserIds: [...userIds], skippedTokenCount };
}

/** True when a live push for this version was already sent within the cooldown window. */
export function isInCooldown(
  recentLivePushes: Array<{ target_version_code?: unknown; created_at?: unknown }>,
  targetVersionCode: number,
  nowMs: number = Date.now(),
): boolean {
  for (const row of recentLivePushes ?? []) {
    if (Number(row?.target_version_code) !== targetVersionCode) continue;
    const at = Date.parse(String(row?.created_at ?? ""));
    if (Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < COOLDOWN_MS) return true;
  }
  return false;
}

export function buildAppUpdateMessage(args: {
  token: string;
  title: string;
  body: string;
  targetVersionCode: number;
  versionName: string;
}) {
  return {
    message: {
      token: args.token,
      notification: { title: args.title, body: args.body },
      data: {
        type: APP_UPDATE_PUSH_TAG,
        version_code: String(args.targetVersionCode),
        version_name: args.versionName,
        store_url: PLAY_STORE_URL,
        url: PLAY_STORE_URL,
        tag: APP_UPDATE_PUSH_TAG,
      },
      android: {
        priority: "HIGH" as const,
        notification: {
          // App updates are general notices (watchman_general).
          channel_id: GENERAL_CHANNEL_ID,
          sound: "default",
          icon: "ic_notification",
          color: "#0d9488",
        },
      },
      webpush: {
        notification: { title: args.title, body: args.body, icon: "/assets/icons/icon-192.webp" },
        fcm_options: { link: PLAY_STORE_URL },
      },
    },
  };
}

export const FCM_BATCH_SIZE = 50;

export function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Global-admin "New Version Available" FCM push for major Watchman releases.
 *
 * Deploy: supabase functions deploy notify-app-update
 *   (JWT verified in-function; do NOT use --no-verify-jwt)
 *
 * Caller: signed-in global app staff (admin / technical_support) or platform
 * staff (platform_owner / platform_ops / platform_support) only — everyone
 * else gets 403. Mirrors is_global_app_staff() / is_platform_staff().
 *
 * Body (JSON):
 *   targetVersionCode  positive integer, e.g. 16
 *   versionName        e.g. "1.0.14"
 *   title              optional (default "Watchman <versionName> is available")
 *   body               optional release notes, max 200 chars
 *   targetMode         "outdated_only" (default) | "all_android"
 *   dryRun             default true — previews counts, sends nothing
 *   force              default false — bypasses the 1-hour same-version cooldown
 *
 * Live sends write an audit row to public.app_update_pushes.
 * Secrets: FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY (same as other
 * notify-* functions).
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SignJWT, importPKCS8 } from "https://esm.sh/jose@5.2.3";
import { corsHeaders, getServiceRoleKey } from "../_shared/auth.ts";
import {
  buildAppUpdateMessage,
  chunkArray,
  FCM_BATCH_SIZE,
  isGlobalOrPlatformStaff,
  isInCooldown,
  parseNotifyAppUpdateInput,
  selectAppUpdateRecipients,
  type PushTokenRow,
  type AppVersionRow,
} from "../_shared/appUpdateNotify.ts";


function json(headers: Record<string, string>, status: number, payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

async function fcmAccessToken(clientEmail: string, privateKeyRaw: string): Promise<string> {
  const pem = privateKeyRaw.replace(/\\n/g, "\n").trim();
  const key = await importPKCS8(pem, "RS256");
  const jwt = await new SignJWT({
    scope: "https://www.googleapis.com/auth/firebase.messaging",
  })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt()
    .setExpirationTime("55m")
    .setIssuer(clientEmail)
    .setSubject(clientEmail)
    .setAudience("https://oauth2.googleapis.com/token")
    .sign(key);
  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const td = (await tr.json()) as { access_token?: string };
  if (!tr.ok || !td.access_token) throw new Error("oauth_failed");
  return td.access_token;
}

Deno.serve(async (req) => {
  const headers = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return json(headers, 405, { error: "Method not allowed" });

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return json(headers, 401, { error: "Unauthorized" });

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRole = getServiceRoleKey();
  if (!supabaseUrl || !serviceRole) {
    console.error("notify-app-update: missing Supabase env");
    return json(headers, 500, { error: "Server misconfigured" });
  }
  const supabase = createClient(supabaseUrl, serviceRole);

  const {
    data: { user: jwtUser },
    error: jwtError,
  } = await supabase.auth.getUser(token);
  if (jwtError || !jwtUser) return json(headers, 401, { error: "Invalid session" });
  const callerId = jwtUser.id;

  // Strict authorization: global app staff or platform staff only.
  let callerRow: Record<string, unknown> | null = null;
  const callerRes = await supabase
    .from("users")
    .select("id, role, platform_role")
    .eq("id", callerId)
    .maybeSingle();
  if (!callerRes.error) {
    callerRow = callerRes.data;
  } else {
    const fallback = await supabase.from("users").select("id, role").eq("id", callerId).maybeSingle();
    callerRow = fallback.data;
  }
  if (!isGlobalOrPlatformStaff(callerRow)) return json(headers, 403, { error: "forbidden" });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(headers, 400, { error: "Invalid JSON" });
  }
  const parsed = parseNotifyAppUpdateInput(body);
  if (!parsed.ok) return json(headers, 400, { error: parsed.error });
  const input = parsed.input;

  // --- Targeting -----------------------------------------------------------
  // PostgREST caps a single select at max_rows (1000), so page both tables
  // with .range() (stable order on a unique column) to reach every device.
  async function fetchAndroidRows<T>(table: string, columns: string, orderBy: string): Promise<T[]> {
    const rows: T[] = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await supabase
        .from(table)
        .select(columns)
        .eq("platform", "android")
        .order(orderBy, { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      rows.push(...(data as T[]));
      if (data.length < pageSize) break;
    }
    return rows;
  }

  let tokenRows: PushTokenRow[];
  try {
    tokenRows = await fetchAndroidRows<PushTokenRow>("user_push_tokens", "token, user_id, platform", "token");
  } catch (tokErr) {
    console.error("notify-app-update user_push_tokens:", (tokErr as Error).message);
    return json(headers, 500, { error: "token_query_failed" });
  }

  let versionRows: AppVersionRow[] = [];
  try {
    versionRows = await fetchAndroidRows<AppVersionRow>(
      "user_app_versions",
      "user_id, platform, app_version_code",
      "user_id",
    );
  } catch {
    versionRows = [];
  }

  const selected = selectAppUpdateRecipients({
    tokens: tokenRows,
    versions: versionRows,
    targetMode: input.targetMode,
    targetVersionCode: input.targetVersionCode,
  });

  const counts = {
    recipientCount: selected.recipientUserIds.length,
    tokenCount: selected.tokens.length,
    skippedTokenCount: selected.skippedTokenCount,
    sampleSkippedCount: selected.skippedTokenCount,
    targetVersionCode: input.targetVersionCode,
    versionName: input.versionName,
    targetMode: input.targetMode,
  };

  if (input.dryRun) {
    return json(headers, 200, { ok: true, dryRun: true, ...counts });
  }

  // --- Cooldown / dedup guard (live sends only) ----------------------------
  if (!input.force) {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data: recent } = await supabase
      .from("app_update_pushes")
      .select("target_version_code, created_at")
      .eq("target_version_code", input.targetVersionCode)
      .eq("dry_run", false)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(5);
    if (isInCooldown(recent ?? [], input.targetVersionCode)) {
      return json(headers, 409, {
        error: "cooldown",
        message:
          "An update push for this version was already sent within the last hour. Pass force: true to send again.",
        ...counts,
      });
    }
  }

  // --- Live send -----------------------------------------------------------
  const projectId = Deno.env.get("FCM_PROJECT_ID") ?? Deno.env.get("project_id");
  const clientEmail = Deno.env.get("FCM_CLIENT_EMAIL") ?? Deno.env.get("client_email");
  const privateKeyRaw = Deno.env.get("FCM_PRIVATE_KEY") ?? Deno.env.get("private_key");
  if (!projectId || !clientEmail || !privateKeyRaw) {
    console.error("notify-app-update: FCM env not set");
    return json(headers, 500, { error: "fcm_not_configured", ...counts });
  }

  let sentCount = 0;
  let failedCount = 0;
  const dead: string[] = [];
  try {
    const accessToken = await fcmAccessToken(clientEmail, privateKeyRaw);
    for (const batch of chunkArray(selected.tokens, FCM_BATCH_SIZE)) {
      const results = await Promise.allSettled(
        batch.map(async (fcmToken) => {
          const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
            method: "POST",
            headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
            body: JSON.stringify(
              buildAppUpdateMessage({
                token: fcmToken,
                title: input.title,
                body: input.body,
                targetVersionCode: input.targetVersionCode,
                versionName: input.versionName,
              }),
            ),
          });
          if (res.ok) return { ok: true as const, dead: false };
          const errText = await res.text();
          const isDead = /UNREGISTERED|NotRegistered|registration.token/i.test(errText);
          if (!isDead) console.warn("notify-app-update fcm fail:", errText.slice(0, 200));
          return { ok: false as const, dead: isDead };
        }),
      );
      for (let i = 0; i < results.length; i += 1) {
        const r = results[i];
        if (r?.status === "fulfilled" && r.value.ok) {
          sentCount += 1;
        } else {
          failedCount += 1;
          if (r?.status === "fulfilled" && r.value.dead) dead.push(batch[i]);
        }
      }
    }
  } catch (err) {
    console.error("notify-app-update send failed:", err);
    return json(headers, 500, { error: "fcm_failed", ...counts });
  }

  if (dead.length > 0) {
    await supabase.from("user_push_tokens").delete().in("token", dead);
  }

  // --- Audit log -----------------------------------------------------------
  const { error: auditErr } = await supabase.from("app_update_pushes").insert({
    triggered_by: callerId,
    target_version_code: input.targetVersionCode,
    version_name: input.versionName,
    title: input.title,
    body: input.body,
    target_mode: input.targetMode,
    recipient_count: counts.recipientCount,
    token_count: counts.tokenCount,
    sent_count: sentCount,
    failed_count: failedCount,
    dry_run: false,
  });
  if (auditErr) console.error("notify-app-update audit insert failed:", auditErr.message);

  return json(headers, 200, { ok: true, dryRun: false, ...counts, sentCount, failedCount });
});

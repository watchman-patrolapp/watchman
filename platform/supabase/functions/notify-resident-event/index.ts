/**
 * Lock-screen pushes for household events: neighbour vouch, area broadcast,
 * new Needs offer (type "wishlist_offer" -> the org's Needs managers).
 *
 * Deploy: supabase functions deploy notify-resident-event
 *
 * Client (signed in): supabase.functions.invoke('notify-resident-event', { body: { type, ... } })
 *
 * Secrets: FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY, PUBLIC_APP_URL (optional)
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SignJWT, importPKCS8 } from "https://esm.sh/jose@5.2.3";
import { getServiceRoleKey } from "../_shared/auth.ts";
import {
  callerSecurityCompanyIds,
  membershipPushCopy,
  pickAuthorizedMembership,
} from "../_shared/residentEventMembership.ts";
import { channelIdForNotificationKind } from "../_shared/notificationChannels.ts";

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

async function fcmAccessToken(clientEmail: string, privateKeyRaw: string) {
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

async function sendPush(
  projectId: string,
  accessToken: string,
  tokens: string[],
  title: string,
  bodyText: string,
  path: string,
  tag: string
) {
  const publicUrl = (Deno.env.get("PUBLIC_APP_URL") ?? "").trim();
  const link = publicUrl ? `${publicUrl.replace(/\/$/, "")}${path}` : path;
  const dead: string[] = [];
  let sent = 0;
  for (const token of tokens) {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token,
          notification: { title, body: bodyText },
          data: { url: path, tag },
          android: {
            priority: "HIGH",
            notification: {
              // Vouches/needs/non-emergency broadcasts -> watchman_general; an explicitly
              // urgent tag/type would route to watchman_sos via the shared helper.
              channel_id: channelIdForNotificationKind(tag),
              sound: "default",
              icon: "ic_notification",
              color: "#0d9488",
            },
          },
          webpush: {
            notification: { title, body: bodyText, icon: "/assets/icons/icon-192.webp" },
            fcm_options: { link },
          },
        },
      }),
    });
    if (res.ok) {
      sent += 1;
      continue;
    }
    const errText = await res.text();
    if (/UNREGISTERED|NotRegistered|registration.token/i.test(errText)) dead.push(token);
  }
  return { sent, dead };
}

// G6: drop recipients who muted this kind (or are in quiet hours). Mandatory
// kinds always pass server-side. Fail closed (throw) if the RPC errors so
// webhooks can retry instead of ignoring mute/quiet hours.
// deno-lint-ignore no-explicit-any
async function filterByNotifyPrefs(supabase: any, userIds: string[], kind: string): Promise<string[]> {
  if (!userIds.length) return userIds;
  const { data, error } = await supabase.rpc("filter_notify_recipients", {
    p_user_ids: userIds,
    p_kind: kind,
    p_channel: "push",
  });
  if (error) {
    console.error("filter_notify_recipients failed:", error.message);
    throw new Error("filter_notify_recipients_failed");
  }
  const allowed = new Set(
    // deno-lint-ignore no-explicit-any
    ((data ?? []) as any[]).map((row) =>
      String(typeof row === "string" ? row : row?.filter_notify_recipients ?? row?.id ?? "")
    )
  );
  return userIds.filter((id) => allowed.has(id));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRole = getServiceRoleKey();
  if (!serviceRole) {
    console.error("notify-resident-event: missing service role key");
    return new Response(JSON.stringify({ error: "Server misconfigured" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  const supabase = createClient(supabaseUrl, serviceRole);

  const {
    data: { user: jwtUser },
    error: jwtError,
  } = await supabase.auth.getUser(token);
  if (jwtError || !jwtUser) {
    return new Response(JSON.stringify({ error: "Invalid session" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  const callerId = jwtUser.id;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const type = String(body.type || "").toLowerCase();
  let title = "";
  let bodyText = "";
  let path = "/resident";
  let tag = "resident_event";
  let recipientIds: string[] = [];

  if (type === "vouch") {
    const residentId = String(body.residentUserId || "").trim();
    if (!residentId || residentId === callerId) {
      return new Response(JSON.stringify({ error: "Invalid vouch target" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const { data: vouch } = await supabase
      .from("resident_verification_vouchers")
      .select("resident_user_id")
      .eq("resident_user_id", residentId)
      .eq("voucher_user_id", callerId)
      .maybeSingle();
    if (!vouch) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    title = "Someone vouched for you";
    bodyText = "Someone in your neighbourhood confirmed they know you.";
    path = "/profile";
    tag = "vouch";
    recipientIds = [residentId];
  } else if (type === "broadcast") {
    const broadcastId = String(body.broadcastId || "").trim();
    if (!broadcastId) {
      return new Response(JSON.stringify({ error: "Missing broadcast" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const { data: broadcast } = await supabase
      .from("area_broadcasts")
      .select("id, organization_id, author_id, headline, body, author_badge")
      .eq("id", broadcastId)
      .maybeSingle();
    if (!broadcast || String(broadcast.author_id) !== callerId) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const orgId = String(broadcast.organization_id);
    // P1: resident street reps / moderators post with author_badge set. Re-check the grant is
    // still active in this org so a revoked rep cannot push an old notice.
    const badge = String(broadcast.author_badge || "");
    if (badge) {
      const { data: grants } = await supabase
        .from("org_capability_grants")
        .select("id, expires_at")
        .eq("user_id", callerId)
        .eq("organization_id", orgId)
        .in("capability", ["resident_broadcaster", "resident_moderator"])
        .is("revoked_at", null);
      const now = Date.now();
      const active = (grants || []).some((g) => !g.expires_at || new Date(g.expires_at).getTime() > now);
      if (!active) {
        return new Response(JSON.stringify({ error: "forbidden" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }
    const ids = new Set<string>();
    const { data: orgUsers } = await supabase.from("users").select("id").eq("organization_id", orgId);
    for (const u of orgUsers || []) ids.add(String(u.id));
    const { data: members } = await supabase
      .from("organization_members")
      .select("user_id")
      .eq("organization_id", orgId)
      .eq("status", "active");
    for (const m of members || []) ids.add(String(m.user_id));
    ids.delete(callerId);
    title = String(broadcast.headline || "").trim() || "Neighbourhood notice";
    if (badge === "street_rep") title = `Street rep: ${title}`;
    else if (badge === "moderator") title = `Moderator: ${title}`;
    bodyText = String(broadcast.body || "").replace(/\s+/g, " ").trim().slice(0, 160);
    path = "/resident";
    tag = "broadcast";
    recipientIds = [...ids];
  } else if (type === "membership") {
    // F29: never trust body status/companyName, and never treat
    // security_admin as global staff. Verify a real
    // resident_security_memberships row (review_security_membership model:
    // global/platform staff, that company's security_admin, or the resident
    // themselves) and derive copy from the DB row + organizations.name.
    // Preferred body: { type:'membership', membershipId, residentUserId? }.
    // Legacy { residentUserId } still works (newest authorized row).
    const membershipId = String(body.membershipId || "").trim();
    const requestedCompanyId = String(body.companyId || body.securityCompanyId || "").trim();

    let membershipQuery = supabase
      .from("resident_security_memberships")
      .select("id, resident_user_id, security_company_id, membership_status")
      .order("updated_at", { ascending: false })
      .limit(20);
    if (membershipId) membershipQuery = membershipQuery.eq("id", membershipId);
    const residentId = String(body.residentUserId || "").trim();
    if (residentId) membershipQuery = membershipQuery.eq("resident_user_id", residentId);
    if (!membershipId && !residentId) {
      return new Response(JSON.stringify({ error: "Invalid membership target" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const forbidden = () =>
      new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    const { data: membershipRows } = await membershipQuery;
    const rows = membershipRows || [];
    const targetResidentId = residentId || String(rows[0]?.resident_user_id || "").trim();
    if (!targetResidentId || rows.some((row) => String(row.resident_user_id) !== targetResidentId)) {
      return forbidden();
    }

    // Caller actor; platform_role may be absent on very old schemas — fall back.
    let actor: Record<string, unknown> | null = null;
    const actorRes = await supabase
      .from("users")
      .select("id, role, platform_role, organization_id")
      .eq("id", callerId)
      .maybeSingle();
    if (!actorRes.error) {
      actor = actorRes.data;
    } else {
      const fallback = await supabase
        .from("users")
        .select("id, role, organization_id")
        .eq("id", callerId)
        .maybeSingle();
      actor = fallback.data;
    }
    const { data: orgMembers } = await supabase
      .from("organization_members")
      .select("organization_id, member_role, status")
      .eq("user_id", callerId)
      .eq("status", "active");

    const orgIds = [
      ...new Set(
        [...rows.map((row) => String(row.security_company_id || "")), String(actor?.organization_id || "")].filter(Boolean),
      ),
    ];
    const orgTypeById: Record<string, string> = {};
    const orgNameById: Record<string, string> = {};
    if (orgIds.length) {
      const { data: orgs } = await supabase.from("organizations").select("id, name, type").in("id", orgIds);
      for (const org of orgs || []) {
        orgTypeById[String(org.id)] = String(org.type || "");
        orgNameById[String(org.id)] = String(org.name || "").trim();
      }
    }

    const callerCompanyIds = callerSecurityCompanyIds(actor, orgMembers || [], orgTypeById);
    const authorized = pickAuthorizedMembership({
      callerId,
      actor,
      callerCompanyIds,
      rows,
      membershipId: membershipId || undefined,
      companyId: requestedCompanyId || undefined,
    });
    if (!authorized) return forbidden();
    const companyId = String(authorized.security_company_id || "");
    const copy = membershipPushCopy(authorized, orgNameById[companyId] || "");
    title = copy.title;
    bodyText = copy.bodyText;
    path = "/profile";
    tag = "membership";
    recipientIds = [targetResidentId];
  } else if (type === "wishlist_offer") {
    // Server-verified: only the offerer, only once per offer, only within 15 min of creating it.
    const offerId = String(body.offerId || "").trim();
    if (!offerId) {
      return new Response(JSON.stringify({ error: "Missing offer" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: claimed } = await supabase
      .from("equipment_wishlist_offers")
      .update({ push_notified_at: new Date().toISOString() })
      .eq("id", offerId)
      .eq("user_id", callerId)
      .is("push_notified_at", null)
      .gt("created_at", since)
      .select("id, organization_id, wishlist_item_id, kind, pledged_amount_cents")
      .maybeSingle();
    if (!claimed) {
      return new Response(JSON.stringify({ ok: true, sent: 0, reason: "not_claimable" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const { data: item } = await supabase
      .from("equipment_wishlist_items")
      .select("title")
      .eq("id", claimed.wishlist_item_id)
      .maybeSingle();
    const { data: who } = await supabase.from("users").select("full_name").eq("id", callerId).maybeSingle();
    const itemTitle = String(item?.title || "a need").trim();
    const name = String(who?.full_name || "").trim() || "A neighbour";
    const cents = Number(claimed.pledged_amount_cents || 0);
    if (claimed.kind === "contribute_cost" && cents > 0) {
      const rands = Math.floor(cents / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
      title = `New pledge: R ${rands} towards ${itemTitle}`;
    } else if (claimed.kind === "contribute_cost") {
      title = `New cost contribution offer: ${itemTitle}`;
    } else {
      title = `New offer to help: ${itemTitle}`;
    }
    title = title.slice(0, 120);
    bodyText = `${name} offered to help. Open Neighbourhood Watch Needs to respond.`;
    path = "/admin/needs?tab=offers";
    tag = "wishlist";
    const { data: ids } = await supabase.rpc("wishlist_offer_notify_ids", { p_org_id: claimed.organization_id });
    recipientIds = ((ids ?? []) as unknown[])
      // deno-lint-ignore no-explicit-any
      .map((row: any) => String(typeof row === "string" ? row : row?.wishlist_offer_notify_ids ?? ""))
      .filter((id) => id && id !== callerId);
  } else {
    return new Response(JSON.stringify({ error: "Unknown type" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    recipientIds = await filterByNotifyPrefs(
      supabase,
      recipientIds,
      type === "wishlist_offer" ? "wishlist" : type,
    );
  } catch (err) {
    console.error("notify-resident-event prefs filter failed:", err);
    return new Response(JSON.stringify({ error: "prefs_filter_failed" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  if (!recipientIds.length) {
    return new Response(JSON.stringify({ ok: true, sent: 0, reason: "muted" }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const { data: tokenRows } = await supabase
    .from("user_push_tokens")
    .select("token")
    .in("user_id", recipientIds.length ? recipientIds : ["00000000-0000-0000-0000-000000000000"]);
  const tokens = (tokenRows || []).map((row) => String(row.token || "")).filter(Boolean);
  if (!tokens.length) {
    return new Response(JSON.stringify({ ok: true, sent: 0 }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const projectId = Deno.env.get("FCM_PROJECT_ID") ?? Deno.env.get("project_id");
  const clientEmail = Deno.env.get("FCM_CLIENT_EMAIL") ?? Deno.env.get("client_email");
  const privateKeyRaw = Deno.env.get("FCM_PRIVATE_KEY") ?? Deno.env.get("private_key");
  if (!projectId || !clientEmail || !privateKeyRaw) {
    return new Response(JSON.stringify({ ok: true, skipped: true, reason: "fcm_not_configured" }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const accessToken = await fcmAccessToken(clientEmail, privateKeyRaw);
    const { sent, dead } = await sendPush(projectId, accessToken, tokens, title, bodyText, path, tag);
    if (dead.length) {
      await supabase.from("user_push_tokens").delete().in("token", dead);
    }
    return new Response(JSON.stringify({ ok: true, sent }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({ error: "fcm_failed" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

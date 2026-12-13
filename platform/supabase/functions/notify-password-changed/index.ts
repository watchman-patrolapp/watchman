/**
 * Sends a transactional “password changed” email via Resend after the user updates their password while signed in.
 *
 * Deploy: npx supabase functions deploy notify-password-changed
 *
 * Secrets (Dashboard → Edge Functions → Secrets):
 *   RESEND_API_KEY          — Resend API key (re_…)
 *   RESEND_FROM_EMAIL       — Verified sender, e.g. no-reply@africuz.co.za
 *   RESEND_FROM_NAME        — optional display name, e.g. Neighbourhood Watch
 *
 * Client: supabase.functions.invoke('notify-password-changed', { body: {} }) with user session.
 * JWT verification is enabled — only signed-in users can call this.
 *
 * Auth (P1-6): the caller JWT is verified in-function via
 * `supabase.auth.getUser(token)`; unverified decoded JWT claims are never
 * trusted. A per-user cooldown (existing `app_notifications` table, kind
 * `password_changed`, plus a best-effort in-isolate map — no new migration)
 * suppresses repeat emails inside PASSWORD_CHANGED_COOLDOWN_MS.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  corsHeaders,
  extractBearerToken,
  getServiceRoleKey,
  isPasswordChangeInCooldown,
  PASSWORD_CHANGED_COOLDOWN_MS,
} from '../_shared/auth.ts'

/** Per-isolate fallback cooldown record: userId -> last notified epoch ms. */
const lastNotifiedByUser = new Map<string, number>()

function json(headers: Record<string, string>, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  const headers = corsHeaders(req)
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers })
  }
  if (req.method !== 'POST') {
    return json(headers, 405, { error: 'Method not allowed' })
  }

  const token = extractBearerToken(req)
  if (!token) {
    return json(headers, 401, { error: 'Unauthorized' })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRole = getServiceRoleKey()
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  if (!supabaseUrl || (!anonKey && !serviceRole)) {
    console.error('notify-password-changed: missing SUPABASE_URL or anon/service key')
    return json(headers, 500, { error: 'Server misconfigured' })
  }

  // Verify the caller JWT server-side. getUser(token) validates signature and
  // expiry against the Auth server; never trust a locally decoded `sub`.
  const authClient = createClient(supabaseUrl, anonKey ?? serviceRole!, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const {
    data: { user },
    error: userErr,
  } = await authClient.auth.getUser(token)
  if (userErr || !user?.id || !user?.email) {
    console.error('notify-password-changed getUser:', userErr)
    return json(headers, 401, { error: 'Unauthorized' })
  }
  const userId = user.id

  const admin = serviceRole
    ? createClient(supabaseUrl, serviceRole, {
        auth: { autoRefreshToken: false, persistSession: false },
      })
    : null

  // Cooldown guard (no new migration): latest password_changed notification
  // in the existing app_notifications table, plus the in-isolate map.
  const nowMs = Date.now()
  let lastNotifiedMs: number | null = lastNotifiedByUser.get(userId) ?? null
  if (admin) {
    const cutoffIso = new Date(nowMs - PASSWORD_CHANGED_COOLDOWN_MS).toISOString()
    try {
      const { data: recent, error: recentErr } = await admin
        .from('app_notifications')
        .select('created_at')
        .eq('user_id', userId)
        .eq('kind', 'password_changed')
        .gte('created_at', cutoffIso)
        .order('created_at', { ascending: false })
        .limit(1)
      if (recentErr) {
        console.warn('notify-password-changed cooldown lookup failed:', recentErr.message)
      } else if (recent?.[0]?.created_at) {
        const dbMs = Date.parse(String(recent[0].created_at))
        if (Number.isFinite(dbMs)) {
          lastNotifiedMs = lastNotifiedMs === null ? dbMs : Math.max(lastNotifiedMs, dbMs)
        }
      }
    } catch (e) {
      console.warn('notify-password-changed cooldown lookup threw:', e)
    }
  }
  if (isPasswordChangeInCooldown(lastNotifiedMs, nowMs)) {
    return json(headers, 200, { ok: true, skipped: true, reason: 'cooldown' })
  }

  const apiKey = Deno.env.get('RESEND_API_KEY')
  const fromEmail = Deno.env.get('RESEND_FROM_EMAIL')
  if (!apiKey || !fromEmail) {
    console.warn('notify-password-changed: RESEND_* not set — skipping email')
    return json(headers, 200, { ok: true, skipped: true, reason: 'resend_not_configured' })
  }

  // Claim the cooldown slot before sending: record in-isolate and (when the
  // service role is available) in app_notifications so other isolates honour
  // it too. A failed send still consumes the slot — anti-spam beats retry.
  lastNotifiedByUser.set(userId, nowMs)
  if (admin) {
    const { error: insertErr } = await admin.from('app_notifications').insert({
      user_id: userId,
      kind: 'password_changed',
      title: 'Password changed',
      body: 'Your password was just changed. If this was not you, contact your coordinator immediately.',
    })
    if (insertErr) {
      console.warn('notify-password-changed cooldown record failed:', insertErr.message)
    }
  }

  const fromName = Deno.env.get('RESEND_FROM_NAME')?.trim() || 'Account security'
  const when = new Date().toISOString()
  const html = `
    <p>Hi,</p>
    <p>The password for your account (<strong>${escapeHtml(user.email)}</strong>) was just changed.</p>
    <p>If this was you, you can ignore this message.</p>
    <p>If you did <strong>not</strong> change your password, sign in if you still can and change it again, or contact your coordinator immediately.</p>
    <p style="color:#666;font-size:12px;margin-top:24px">Time (UTC): ${escapeHtml(when)}</p>
  `

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: `${fromName} <${fromEmail}>`,
      to: [user.email],
      subject: 'Your password was changed',
      html,
    }),
  })

  if (!res.ok) {
    const text = await res.text()
    console.error('Resend error:', res.status, text)
    return json(headers, 502, { error: 'Failed to send email', detail: text })
  }

  return json(headers, 200, { ok: true })
})

function escapeHtml(s: string) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

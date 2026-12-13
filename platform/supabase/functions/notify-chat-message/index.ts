/**
 * Emergency chat → FCM push for all registered devices except the sender.
 *
 * Deploy: supabase functions deploy notify-chat-message --no-verify-jwt
 *
 * Secrets (Dashboard → Edge Functions → Secrets):
 *   CHAT_NOTIFY_WEBHOOK_SECRET   — random string; same value in Database Webhook header
 *   FCM_PROJECT_ID               — Firebase project id
 *   FCM_CLIENT_EMAIL             — service account client_email
 *   FCM_PRIVATE_KEY              — service account private_key (PEM; use \n for newlines in secret)
 *   PUBLIC_APP_URL               — optional; e.g. https://yourapp.vercel.app (webpush deep link)
 *
 * Database Webhook (Dashboard → Database → Webhooks):
 *   Table: chat_messages, Events: INSERT
 *   HTTP Request URL: https://<ref>.supabase.co/functions/v1/notify-chat-message
 *   HTTP Headers: x-chat-notify-secret: <CHAT_NOTIFY_WEBHOOK_SECRET>
 *
 * Firebase: enable Cloud Messaging; use a service account with Firebase Cloud Messaging API enabled.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { SignJWT, importPKCS8 } from 'https://esm.sh/jose@5.2.3'
import { corsHeaders, getServiceRoleKey, requireWebhookSecret } from '../_shared/auth.ts'
import { isCriticalChatRecord } from '../_shared/chatNotify.ts'
import { channelIdForChatMessage } from '../_shared/notificationChannels.ts'

// G6: drop recipients who muted this kind (or are in quiet hours). Mandatory
// kinds always pass server-side. Fail closed (throw) if the RPC errors so
// webhooks can retry instead of ignoring mute/quiet hours.
// deno-lint-ignore no-explicit-any
async function filterByNotifyPrefs(supabase: any, userIds: string[], kind: string): Promise<string[]> {
  if (!userIds.length) return userIds
  const { data, error } = await supabase.rpc('filter_notify_recipients', {
    p_user_ids: userIds,
    p_kind: kind,
    p_channel: 'push',
  })
  if (error) {
    console.error('filter_notify_recipients failed:', error.message)
    throw new Error('filter_notify_recipients_failed')
  }
  const allowed = new Set(
    // deno-lint-ignore no-explicit-any
    ((data ?? []) as any[]).map((row) =>
      String(typeof row === 'string' ? row : row?.filter_notify_recipients ?? row?.id ?? '')
    )
  )
  return userIds.filter((id) => allowed.has(id))
}

Deno.serve(async (req) => {
  const headers = corsHeaders(req)
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })

  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers })
  }

  const denied = requireWebhookSecret(req, 'CHAT_NOTIFY_WEBHOOK_SECRET', 'x-chat-notify-secret')
  if (denied) return denied

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const serviceRole = getServiceRoleKey()
  if (!serviceRole) {
    console.error('notify-chat-message: missing service role key')
    return new Response(JSON.stringify({ error: 'Server misconfigured' }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  const record = (body.record ?? body) as Record<string, unknown>
  const senderRaw = record?.sender_id ?? record?.user_id
  if (senderRaw == null || senderRaw === '') {
    return new Response(JSON.stringify({ error: 'Missing record.sender_id' }), {
      status: 400,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  const senderId = String(senderRaw)
  let senderName = String(record.sender_name ?? '').trim()
  const text = (String(record.text ?? record.content ?? '') || 'New message').slice(0, 200)
  const roomId = String(record.room_id ?? '').trim()

  // Prefer FCM_* names; accept JSON-style names from Dashboard (project_id, client_email, private_key).
  const projectId = Deno.env.get('FCM_PROJECT_ID') ?? Deno.env.get('project_id')
  const clientEmail = Deno.env.get('FCM_CLIENT_EMAIL') ?? Deno.env.get('client_email')
  const privateKeyRaw = Deno.env.get('FCM_PRIVATE_KEY') ?? Deno.env.get('private_key')
  if (!projectId || !clientEmail || !privateKeyRaw) {
    console.warn('notify-chat-message: FCM env not set — skipping push')
    return new Response(JSON.stringify({ ok: true, skipped: true, reason: 'fcm_not_configured' }), {
      status: 200,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(supabaseUrl, serviceRole)

  const OPS_ROLES = new Set([
    'admin',
    'technical_support',
    'nw_admin',
    'committee',
    'patroller',
    'volunteer',
    'investigator',
    'security_admin',
  ])
  const isOpsRole = (role: unknown) =>
    OPS_ROLES.has(String(role || '').trim().toLowerCase().replace(/-/g, '_'))

  const visibility = String(record.visibility ?? 'patrol')
  // F24: only the trusted DB column escalates to SOS. Message text such as
  // "SOS help" on a resident row must never be treated as critical.
  // post_sos_chat_message() (Batch 8) writes is_critical=true, visibility='patrol'.
  const isCritical = isCriticalChatRecord(record)
  const organizationId = String(record.organization_id ?? '').trim()

  // Fail closed: never fan out to every device when org is missing.
  if (!organizationId) {
    console.warn('notify-chat-message: missing organization_id — skipping push')
    return new Response(JSON.stringify({ ok: true, sent: 0, reason: 'no_organization_id' }), {
      status: 200,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  // If sender_name is missing in the row payload, resolve from profiles.
  if (!senderName) {
    try {
      const { data: senderProfile } = await supabase
        .from('profiles')
        .select('display_name, full_name')
        .eq('id', senderId)
        .single()
      senderName =
        String(senderProfile?.display_name ?? senderProfile?.full_name ?? '').trim() || 'Someone'
    } catch {
      senderName = 'Someone'
    }
  }

  let tokenQuery = supabase.from('user_push_tokens').select('token, user_id').neq('user_id', senderId)

  // Always constrain recipients to the message organization (critical and non-critical).
  {
    const orgIds = new Set<string>()
    const { data: orgUsers } = await supabase.from('users').select('id').eq('organization_id', organizationId)
    for (const u of orgUsers ?? []) orgIds.add(String(u.id))
    const { data: members } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId)
      .eq('status', 'active')
    for (const m of members ?? []) orgIds.add(String(m.user_id))
    orgIds.delete(senderId)
    const memberIds = [...orgIds]
    if (memberIds.length === 0) {
      return new Response(JSON.stringify({ ok: true, sent: 0, reason: 'no_org_members' }), {
        status: 200,
        headers: { ...headers, 'Content-Type': 'application/json' },
      })
    }
    tokenQuery = tokenQuery.in('user_id', memberIds)
  }

  if (!isCritical && roomId) {
    // Optional room-targeting: further narrow to room_members when that table exists.
    try {
      const { data: members, error: memberErr } = await supabase
        .from('room_members')
        .select('user_id')
        .eq('room_id', roomId)
        .neq('user_id', senderId)
      if (!memberErr) {
        const memberIds = (members ?? []).map((m) => String(m.user_id)).filter(Boolean)
        if (memberIds.length === 0) {
          return new Response(JSON.stringify({ ok: true, sent: 0, reason: 'no_room_members' }), {
            status: 200,
            headers: { ...headers, 'Content-Type': 'application/json' },
          })
        }
        tokenQuery = tokenQuery.in('user_id', memberIds)
      }
    } catch {
      // room_members may not exist — keep org-scoped tokenQuery
    }
  }

  const { data: rows, error: tokErr } = await tokenQuery

  if (tokErr) {
    console.error(tokErr)
    return new Response(JSON.stringify({ error: tokErr.message }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  let recipientRows = rows ?? []
  try {
    // Defense in depth: re-filter to org (already applied above).
    if (organizationId) {
      const orgIds = new Set<string>()
      const { data: orgUsers } = await supabase.from('users').select('id').eq('organization_id', organizationId)
      for (const u of orgUsers ?? []) orgIds.add(String(u.id))
      const { data: members } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', organizationId)
        .eq('status', 'active')
      for (const m of members ?? []) orgIds.add(String(m.user_id))
      if (orgIds.size > 0) {
        recipientRows = recipientRows.filter((r) => orgIds.has(String(r.user_id)))
      }
    }

    const userIds = [...new Set(recipientRows.map((r) => String(r.user_id || '')).filter(Boolean))]
    if (userIds.length > 0 && !isCritical) {
      const { data: userRows, error: userErr } = await supabase
        .from('users')
        .select('id, role')
        .in('id', userIds)
      if (!userErr) {
        const roleById = new Map((userRows ?? []).map((u) => [String(u.id), u.role]))
        const wantOps = visibility !== 'resident'
        recipientRows = recipientRows.filter((r) => {
          const ops = isOpsRole(roleById.get(String(r.user_id)))
          return wantOps ? ops : !ops
        })
      }
    }
  } catch (e) {
    console.warn('notify-chat-message: role filter skipped', e)
  }

  // G6: per-user notification prefs (SOS/critical is mandatory server-side).
  try {
    const prefIds = [...new Set(recipientRows.map((r) => String(r.user_id || '')).filter(Boolean))]
    const allowed = new Set(await filterByNotifyPrefs(supabase, prefIds, isCritical ? 'sos' : 'chat'))
    recipientRows = recipientRows.filter((r) => allowed.has(String(r.user_id)))
  } catch (err) {
    console.error('notify-chat-message prefs filter failed:', err)
    return new Response(JSON.stringify({ error: 'prefs_filter_failed' }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  const tokens = recipientRows.map((r) => r.token as string).filter(Boolean)
  if (tokens.length === 0) {
    return new Response(JSON.stringify({ ok: true, sent: 0 }), {
      status: 200,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  const pem = privateKeyRaw.replace(/\\n/g, '\n').trim()
  let accessToken: string
  try {
    const key = await importPKCS8(pem, 'RS256')
    const jwt = await new SignJWT({
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuedAt()
      .setExpirationTime('55m')
      .setIssuer(clientEmail)
      .setSubject(clientEmail)
      .setAudience('https://oauth2.googleapis.com/token')
      .sign(key)

    const tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    })
    const td = (await tr.json()) as { access_token?: string; error?: string }
    if (!tr.ok || !td.access_token) {
      console.error('oauth2', td)
      return new Response(JSON.stringify({ error: 'oauth_failed', detail: td }), {
        status: 500,
        headers: { ...headers, 'Content-Type': 'application/json' },
      })
    }
    accessToken = td.access_token
  } catch (e) {
    console.error(e)
    return new Response(JSON.stringify({ error: 'fcm_auth_failed', detail: String(e) }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    })
  }

  const publicUrl = (Deno.env.get('PUBLIC_APP_URL') ?? '').trim()
  const opsTitle = isCritical
    ? `SOS — ${senderName}`
    : visibility === 'resident'
      ? `Neighbour chat — ${senderName}`
      : `Watchman — ${senderName}`
  const opsBody = `${senderName}: ${text}`.slice(0, 400)
  const streetTitle = 'SOS on your street'
  const streetBody = 'A household in your neighbourhood needs help. Patrol has been notified.'

  let roleById = new Map<string, unknown>()
  try {
    const ids = [...new Set(recipientRows.map((r) => String(r.user_id || '')).filter(Boolean))]
    if (ids.length) {
      const { data: userRows } = await supabase.from('users').select('id, role').in('id', ids)
      roleById = new Map((userRows ?? []).map((u) => [String(u.id), u.role]))
    }
  } catch {
    /* titles fall back to ops copy */
  }

  let sent = 0
  const dead: string[] = []

  for (const row of recipientRows) {
    const token = String(row.token || '')
    if (!token) continue
    const ops = isOpsRole(roleById.get(String(row.user_id)))
    const streetAlert = isCritical && !ops
    const title = streetAlert ? streetTitle : opsTitle
    const bodyText = streetAlert ? streetBody : opsBody
    const path = streetAlert ? '/sos' : '/chat'
    const webLink = publicUrl.length > 0 ? `${publicUrl.replace(/\/$/, '')}${path}` : path
    const webpush = {
      notification: {
        title,
        body: bodyText,
        icon: '/assets/icons/icon-192.webp',
        badge: '/assets/icons/icon-192.webp',
      },
      fcm_options: { link: webLink },
    }

    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          token,
          notification: { title, body: bodyText },
          data: {
            url: path,
            tag: streetAlert ? 'sos_street' : 'emergency_chat',
            senderId,
            visibility,
            isCritical: isCritical ? 'true' : 'false',
            ...(String(record.id ?? '').trim()
              ? { messageId: String(record.id) }
              : {}),
            ...(roomId ? { roomId } : {}),
          },
          android: {
            priority: 'HIGH',
            notification: {
              // Critical/SOS to watchman_sos (DND-bypassing), regular chat to watchman_chat.
              channel_id: channelIdForChatMessage({ isCritical }),
              sound: 'default',
              icon: 'ic_notification',
              color: '#FFA532',
            },
          },
          webpush,
        },
      }),
    })

    if (res.ok) {
      sent++
      continue
    }

    const errText = await res.text()
    console.warn('fcm send fail', token.slice(0, 14), errText.slice(0, 200))
    if (/UNREGISTERED|NotRegistered|registration.token/i.test(errText)) {
      dead.push(token)
    }
  }

  if (dead.length > 0) {
    await supabase.from('user_push_tokens').delete().in('token', dead)
  }

  return new Response(JSON.stringify({ ok: true, sent, attempted: tokens.length }), {
    status: 200,
    headers: { ...headers, 'Content-Type': 'application/json' },
  })
})

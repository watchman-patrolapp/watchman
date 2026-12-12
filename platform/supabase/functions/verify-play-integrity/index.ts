/**
 * Verify a Google Play Integrity token and audit the verdict.
 *
 * Deploy: supabase functions deploy verify-play-integrity
 * (JWT-verified: callers must send a valid Supabase user access token.)
 *
 * Secrets (Dashboard → Edge Functions → Secrets):
 *   PLAY_INTEGRITY_MODE                     — 'log_only' (default) or 'enforce'
 *   PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON     — service-account JSON with
 *                                             client_email + private_key, granted
 *                                             only the Play Integrity API access
 *                                             needed in Play Console / Google Cloud.
 *
 * Behaviour:
 *   - Default mode is log_only: verdicts are audited but never block the caller.
 *   - Unconfigured (no service-account JSON) audits reason 'unconfigured' and
 *     returns 200 in log_only mode, 503 in enforce mode.
 *   - enforce mode returns 403 only when the verdict fails.
 *   - Every outcome writes one row to public.play_integrity_checks
 *     (service_role only; global/platform staff may SELECT it).
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { getServiceRoleKey } from '../_shared/auth.ts'
import {
  createGoogleServiceAccountJwt,
  evaluateIntegrityPayload,
  GOOGLE_OAUTH_TOKEN_URL,
  isPlayIntegrityAction,
  PLAY_INTEGRITY_MAX_AGE_MS,
  PLAY_INTEGRITY_PACKAGE_NAME,
  PLAY_INTEGRITY_SCOPE,
  resolveIntegrityMode,
  type GoogleServiceAccount,
  type IntegrityEvaluation,
} from '../_shared/playIntegrity.ts'

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin')
  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin } : { 'Access-Control-Allow-Origin': '*' }),
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-supabase-api-version, prefer',
    'Access-Control-Max-Age': '86400',
  }
}

function jsonResponse(headers: Record<string, string>, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  })
}

// deno-lint-ignore no-explicit-any
async function insertAuditRow(supabase: any, row: Record<string, unknown>): Promise<void> {
  try {
    const { error } = await supabase.from('play_integrity_checks').insert(row)
    if (error) console.error('verify-play-integrity: audit insert failed:', error.message || error)
  } catch (e) {
    console.error('verify-play-integrity: audit insert failed:', e)
  }
}

function parseServiceAccount(raw: string | null | undefined): GoogleServiceAccount | null {
  if (!raw?.trim()) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const clientEmail = String(parsed.client_email ?? '').trim()
    const privateKey = String(parsed.private_key ?? '')
    if (!clientEmail || !privateKey) return null
    return { client_email: clientEmail, private_key: privateKey }
  } catch {
    return null
  }
}

async function exchangeJwtForAccessToken(serviceAccount: GoogleServiceAccount): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000)
  const assertion = await createGoogleServiceAccountJwt(serviceAccount, PLAY_INTEGRITY_SCOPE, nowSec)
  const res = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  })
  const data = (await res.json().catch(() => ({}))) as { access_token?: string }
  if (!res.ok || !data.access_token) {
    throw new Error(`oauth_token_exchange_failed_${res.status}`)
  }
  return data.access_token
}

Deno.serve(async (req) => {
  const headers = corsHeaders(req)

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers })
  }
  if (req.method !== 'POST') {
    return jsonResponse(headers, 405, { error: 'Method not allowed' })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = getServiceRoleKey()
  if (!supabaseUrl || !serviceRoleKey) {
    console.error('verify-play-integrity: missing SUPABASE_URL / service role key')
    return jsonResponse(headers, 500, { error: 'Server misconfigured' })
  }

  const authHeader = req.headers.get('Authorization') ?? ''
  const token = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (!token) {
    return jsonResponse(headers, 401, { error: 'Please sign in again.' })
  }

  // deno-lint-ignore no-explicit-any
  const supabaseAdmin: any = createClient(supabaseUrl, serviceRoleKey)
  const {
    data: { user },
    error: jwtError,
  } = await supabaseAdmin.auth.getUser(token)
  if (jwtError || !user) {
    return jsonResponse(headers, 401, { error: 'Your session has expired. Please sign in again.' })
  }

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return jsonResponse(headers, 400, { error: 'Invalid JSON' })
  }

  const integrityToken = typeof body.integrityToken === 'string' ? body.integrityToken.trim() : ''
  const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : ''
  const action = isPlayIntegrityAction(body.action) ? body.action : null
  if (!integrityToken || !nonce || !action) {
    return jsonResponse(headers, 400, {
      error: 'integrityToken, nonce and a valid action are required',
    })
  }

  const mode = resolveIntegrityMode(Deno.env.get('PLAY_INTEGRITY_MODE'))
  const enforced = mode === 'enforce'
  const serviceAccount = parseServiceAccount(Deno.env.get('PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON'))

  if (!serviceAccount) {
    await insertAuditRow(supabaseAdmin, {
      user_id: user.id,
      action,
      mode,
      passed: false,
      reason: 'unconfigured',
      app_verdict: null,
      device_verdicts: null,
      account_verdict: null,
      package_name: PLAY_INTEGRITY_PACKAGE_NAME,
    })
    return jsonResponse(headers, enforced ? 503 : 200, {
      ok: !enforced,
      passed: false,
      mode,
      enforced,
      reason: 'unconfigured',
    })
  }

  let evaluation: IntegrityEvaluation = {
    passed: false,
    reason: 'decode_error',
    appVerdict: null,
    deviceVerdicts: [],
    accountVerdict: null,
    packageName: null,
  }
  try {
    const accessToken = await exchangeJwtForAccessToken(serviceAccount)
    const decodeRes = await fetch(
      `https://playintegrity.googleapis.com/v1/${PLAY_INTEGRITY_PACKAGE_NAME}:decodeIntegrityToken`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ integrity_token: integrityToken }),
      },
    )
    if (!decodeRes.ok) {
      console.error('verify-play-integrity: decodeIntegrityToken failed:', decodeRes.status)
    } else {
      const payload = await decodeRes.json().catch(() => null)
      evaluation = evaluateIntegrityPayload(payload, {
        expectedPackageName: PLAY_INTEGRITY_PACKAGE_NAME,
        expectedNonce: nonce,
        nowMs: Date.now(),
        maxAgeMs: PLAY_INTEGRITY_MAX_AGE_MS,
      })
    }
  } catch (e) {
    console.error('verify-play-integrity: verification failed:', e)
  }

  await insertAuditRow(supabaseAdmin, {
    user_id: user.id,
    action,
    mode,
    passed: evaluation.passed,
    reason: evaluation.reason,
    app_verdict: evaluation.appVerdict,
    device_verdicts: evaluation.deviceVerdicts.length ? evaluation.deviceVerdicts : null,
    account_verdict: evaluation.accountVerdict,
    package_name: evaluation.packageName ?? PLAY_INTEGRITY_PACKAGE_NAME,
  })

  const ok = evaluation.passed || !enforced
  return jsonResponse(headers, enforced && !evaluation.passed ? 403 : 200, {
    ok,
    passed: evaluation.passed,
    mode,
    enforced,
    reason: evaluation.reason,
  })
})

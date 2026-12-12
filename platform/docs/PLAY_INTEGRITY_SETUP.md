# Google Play Integrity API — setup (log-only first)

Watchman (`za.co.africuz.watchman`) attests the Android app with the Play
Integrity API. The flow ships in `log_only` mode: verdicts are audited in
`public.play_integrity_checks` but **never block** login, SOS, or any other
action. Flip to `enforce` only after reviewing the audit rows.

Components:

- Android: `PlayIntegrityPlugin` (`platform/android/.../PlayIntegrityPlugin.java`)
  requests an integrity token with a per-call nonce.
- Web/Capacitor: `attestPlayIntegrity(action)` in
  `platform/web/src/utils/playIntegrity.js` (no-op off Android native;
  `session` checks throttled to once per app session).
- Edge Function: `verify-play-integrity` exchanges a service-account JWT for
  an OAuth2 token, calls `decodeIntegrityToken`, evaluates the verdict
  (`platform/supabase/functions/_shared/playIntegrity.ts`), and writes the
  audit row with `service_role`.
- DB: migration `20261212190000_play_integrity_checks.sql` (apply manually in
  the Supabase SQL editor; see `MIGRATION_STATUS.md`). Only global app staff /
  platform staff can SELECT the audit table.

## 1. Link Google Cloud in Play Console

1. In [Play Console](https://play.google.com/console) open the Watchman app →
   **Release → API access** (or **Setup → API access**).
2. Link the Google Cloud project that owns the Play listing, following the
   in-console flow. The Play Integrity API needs this link to know responses
   for this package.

## 2. Enable the Play Integrity API

1. In [Google Cloud Console](https://console.cloud.google.com/apis) select the
   linked project → **APIs & Services → Library → Play Integrity API →
   Enable**.
2. Note the **cloud project number** (project overview / API access page).
   Set it as `VITE_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER` for mobile builds
   (`platform/web/.env` used by `build:mobile`) so tokens are bound to the
   right cloud project.

## 3. Create a least-privilege service account

1. **IAM & Admin → Service Accounts → Create** (e.g.
   `play-integrity-verifier@<project>.iam.gserviceaccount.com`).
2. Grant **no broad IAM roles** (no Editor/Viewer on the project). Access to
   `decodeIntegrityToken` is governed by the Play Console API-access link for
   this app, not by project IAM roles.
3. **Keys → Add key → Create new key → JSON**, download the key. You will set
   it as a secret below; never commit it.

## 4. Set Supabase secrets and deploy

Run from `platform/supabase/` (service-account JSON minified to one line):

```bash
npx supabase@2 secrets set PLAY_INTEGRITY_MODE=log_only
npx supabase@2 secrets set PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON="$(cat /path/to/key.json)"
npx supabase@2 functions deploy verify-play-integrity
```

The function is JWT-verified by default: `supabase.functions.invoke` from the
signed-in app sends the user token automatically. Do not deploy with
`--no-verify-jwt`.

## 5. Verify log-only attestation

1. Apply `20261212190000_play_integrity_checks.sql` in the Supabase SQL editor.
2. Release a build containing the Android plugin + web helper, sign in on a
   Play-installed device, and check:

```sql
select created_at, action, mode, passed, reason, app_verdict, device_verdicts
from public.play_integrity_checks
order by created_at desc
limit 20;
```

Expect `mode = 'log_only'` and `reason = 'ok'` for genuine installs.
`reason = 'unconfigured'` means the service-account secret is missing/invalid;
`play_not_recognized` / `device_integrity_failed` on real devices usually mean
the build was sideloaded or Play Services is unavailable — investigate before
enforcing.

## 6. Flip to enforce (when ready)

1. Confirm a representative sample of audit rows passes.
2. `npx supabase@2 secrets set PLAY_INTEGRITY_MODE=enforce`
3. Redeploy is **not** needed (the mode is read per request). In enforce mode
   failed verdicts return HTTP 403; unconfigured service account returns 503.
4. Roll back instantly by setting `PLAY_INTEGRITY_MODE=log_only` again.

Note: enforce mode only rejects the `verify-play-integrity` call itself. Wire
it into a blocking surface (e.g. SOS creation) deliberately and separately;
this rollout intentionally never blocks login or emergency SOS from the
client.

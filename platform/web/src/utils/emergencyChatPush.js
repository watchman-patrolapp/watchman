import { Capacitor } from '@capacitor/core';
import { supabase } from '../supabase/client';
import { resolvePushDeepLink } from './pushDeepLink';

let listenersAttached = false;

/** Push deep link received before the router host was listening (cold start). */
let pendingPushPath = '';

export function consumePendingPushPath() {
  const path = pendingPushPath;
  pendingPushPath = '';
  return path;
}

/** Queue + broadcast a resolved in-app push path for the router host in App.jsx. */
export function dispatchPushNavigation(path) {
  if (!path || typeof path !== 'string' || !path.startsWith('/')) return;
  pendingPushPath = path;
  try {
    window.dispatchEvent(new CustomEvent('watchman-push-navigate', { detail: { path } }));
  } catch {
    /* host also polls the pending slot on mount */
  }
}

/**
 * Registers FCM (Android/iOS) and saves the token to user_push_tokens for the
 * notify-chat-message Edge Function. No-op on web until Firebase web push is wired.
 *
 * @param {string} userId
 * @param {{ requestPermission?: boolean }} [options] - If `requestPermission` is false, does not prompt; only registers when already granted.
 */
export async function registerEmergencyChatPush(userId, options = {}) {
  const requestPermission = options.requestPermission !== false;
  if (!userId || !Capacitor.isNativePlatform()) return;

  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');

    let perm = await PushNotifications.checkPermissions();
    if (perm.receive !== 'granted') {
      if (!requestPermission) return;
      perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== 'granted') return;

    if (!listenersAttached) {
      listenersAttached = true;

      await PushNotifications.addListener('registration', async ({ value }) => {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const uid = session?.user?.id;
        if (!uid || !value) return;
        const { error } = await supabase.from('user_push_tokens').upsert(
          {
            user_id: uid,
            token: value,
            platform: Capacitor.getPlatform(),
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id,token' }
        );
        if (error) console.warn('user_push_tokens upsert:', error.message);
      });

      PushNotifications.addListener('registrationError', (err) => {
        console.warn('Push registration error:', err);
      });

      // Tap handling for every sender (warm resume and cold start alike):
      // resolvePushDeepLink maps the FCM data payload to a Play Store action
      // ("New Version Available") or an in-app route; anything unknown falls
      // back to the dashboard instead of doing nothing.
      PushNotifications.addListener('pushNotificationActionPerformed', async (action) => {
        const data = action?.notification?.data ?? {};
        const target = resolvePushDeepLink(data);
        if (target.kind === 'play-store') {
          try {
            const { openPlayStoreListing } = await import('./appUpdateNative');
            if (await openPlayStoreListing()) return;
          } catch {
            /* fall through to the explicit store URL below */
          }
          const storeUrl = String(target.storeUrl || data.store_url || '').trim();
          if (/^https:\/\//i.test(storeUrl)) {
            window.open(storeUrl, '_blank', 'noopener');
          }
          return;
        }
        dispatchPushNavigation(target.path);
      });
    }

    await PushNotifications.register();
  } catch (e) {
    console.warn('Emergency chat push:', e?.message || e);
  }
}

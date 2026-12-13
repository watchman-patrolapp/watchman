// src/main.jsx
import React from 'react'
import ReactDOM from 'react-dom/client'
import { Capacitor } from '@capacitor/core'
import { applyInitialTheme } from './utils/theme'
import App from './App'
import './index.css'
import { AuthProvider } from './auth/AuthProvider'
import { ActiveOrganizationProvider } from './auth/ActiveOrganizationProvider'
import ErrorBoundary from './components/ErrorBoundary'
import AppToaster from './components/layout/AppToaster'
import { lazy, Suspense } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { supabase } from './supabase/client';
import { initSentry } from './utils/initSentry';
import { installChunkLoadRecovery } from './utils/chunkLoadRecovery';
import { FCM_PUSH_SCOPE, fcmRegistrationPlan } from './offline/policy';
import { purgeStaleOfflineCache } from './offline/snapshots';

const ReactQueryDevtools =
  import.meta.env.DEV &&
  lazy(() =>
    import('@tanstack/react-query-devtools').then((mod) => ({
      default: mod.ReactQueryDevtools,
    }))
  )

installChunkLoadRecovery();

function serviceWorkerScriptUrl(registration) {
  if (!registration) return '';
  const worker = registration.active || registration.waiting || registration.installing;
  return worker?.scriptURL || '';
}

function scopePath(registration) {
  try {
    return new URL(registration.scope).pathname || '/';
  } catch {
    return '/';
  }
}

/**
 * The app shell worker owns scope "/". Push stays on its own scope so it
 * cannot replace the shell. A legacy root registration of either worker is
 * moved aside; /sw.js itself is left so a deploy can update it in place.
 */
async function registerFcmServiceWorkerWhenNeeded() {
  if (import.meta.env.DEV) return;
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  if (Capacitor.isNativePlatform()) return;

  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    for (const reg of regs) {
      const plan = fcmRegistrationPlan({
        scriptUrl: serviceWorkerScriptUrl(reg),
        scopePath: scopePath(reg),
      });
      if (plan !== 'move-to-push-scope') continue;
      try {
        await reg.unregister();
      } catch {
        /* keep going; push is optional */
      }
    }
    const scoped = await navigator.serviceWorker.getRegistration(FCM_PUSH_SCOPE);
    const scopedUrl = serviceWorkerScriptUrl(scoped);
    if (!scopedUrl.includes('firebase-messaging-sw')) {
      await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: FCM_PUSH_SCOPE });
    }
  } catch {
    /* FCM registration is best-effort; chat still works without push */
  }
}

function setupFcmNotificationBridge() {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker?.addEventListener) return;
  navigator.serviceWorker.addEventListener('message', (event) => {
    // NAVIGATE_PUSH: resolved deep link from the FCM service worker.
    // NAVIGATE_TO_CHAT: legacy message from older service workers.
    if (event.data?.type === 'NAVIGATE_PUSH') {
      const path = String(event.data.path || '');
      if (path.startsWith('/') && !path.startsWith('//')) window.location.assign(path);
      return;
    }
    if (event.data?.type !== 'NAVIGATE_TO_CHAT') return;
    const roomId = event.data.roomId;
    const qs = roomId ? `?room=${encodeURIComponent(roomId)}` : '';
    window.location.assign(`/chat${qs}`);
  });
}

void registerFcmServiceWorkerWhenNeeded();
void purgeStaleOfflineCache();
setupFcmNotificationBridge();

initSentry();
if (import.meta.env.DEV) {
  window.supabase = supabase;
}

// Drop stale dev service workers (Workbox) so localhost uses plain network + Vite HMR.
if (import.meta.env.DEV && typeof navigator !== 'undefined' && navigator.serviceWorker) {
  navigator.serviceWorker.getRegistrations().then((regs) => {
    regs.forEach((r) => void r.unregister());
  });
}

// Configure React Query client
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5, // 5 minutes
      gcTime: 1000 * 60 * 30, // 30 minutes (TanStack Query v5; was cacheTime in v4)
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

applyInitialTheme()

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        <AuthProvider>
          <ActiveOrganizationProvider>
            <AppToaster />
            <App />
          </ActiveOrganizationProvider>
        </AuthProvider>
        {ReactQueryDevtools ? (
          <Suspense fallback={null}>
            <ReactQueryDevtools initialIsOpen={false} />
          </Suspense>
        ) : null}
      </ErrorBoundary>
    </QueryClientProvider>
  </React.StrictMode>
)

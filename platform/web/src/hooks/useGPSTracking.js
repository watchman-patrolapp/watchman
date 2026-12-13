import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { Capacitor } from '@capacitor/core';
import { devLog, devWarn } from '../utils/devLog';
import toast from '../utils/notify';
import { distanceMeters, getGpsUploadThrottle } from '../utils/dataSaverProfile';
import { getWorkingOrganizationId } from '../utils/organizationScope';
import { sharedGeolocation } from '../geo/sharedGeolocationClient';
import {
  backgroundStartFailedMessage,
  chooseAndroidTrackingMode,
  startBackgroundWatcher,
  stopBackgroundWatcher,
} from '../geo/androidPatrolSession';
import { flushPatrolLocations, installPatrolLocationFlushListeners, submitPatrolPoint } from '../geo/patrolLocationSync';
import { friendlyTrackingMessage, recordedAtFromFix } from '../geo/patrolTrackingPlan';
import {
  applyWatchOptions,
  cancelPendingRestart,
  effectiveHistoryLimit,
  scheduleRestart,
  trimHistoryForFix,
} from './gpsWatchOptions';

async function ensureNativeLocationPermission() {
  if (!Capacitor.isNativePlatform()) return true;
  try {
    const { Geolocation } = await import('@capacitor/geolocation');
    let perm = await Geolocation.checkPermissions();
    if (perm.location !== 'granted') {
      perm = await Geolocation.requestPermissions();
    }
    return perm.location === 'granted';
  } catch (e) {
    devWarn('Native location permission check failed', e);
    return false;
  }
}

// ==========================================
// GLOBAL GPS SINGLETON - Persists across navigation
// ==========================================

export const globalGPS = {
  watchId: null,
  listeners: new Set(),
  location: null,
  history: [],
  error: null,
  isActive: false,
  isLoading: true,
  hasPermission: false,
  currentPatrolId: null,
  userId: null,
  lastTrackUploadAt: 0,
  lastTrackLat: null,
  lastTrackLng: null,
  /** Last options used for watch — needed when resuming after tab visibility / pauseWatch */
  lastWatchOptions: null,
  _autoStopClear: null,
  _releaseShared: null,
  _releaseBackground: null,
  _trackingMode: null,
  _announced: null,
  _session: 0,
  _starting: false,
  /** Live history limit, refreshed by every start() so running fix handlers drop stale values. */
  _historyLimit: 50,
  _restartTimeout: null,

  subscribe(listener) {
    this.listeners.add(listener);
    listener({
      location: this.location,
      history: this.history,
      error: this.error,
      isActive: this.isActive,
      isLoading: this.isLoading
    });
    return () => this.listeners.delete(listener);
  },

  notify(updates) {
    Object.assign(this, updates);
    const state = {
      location: this.location,
      history: this.history,
      error: this.error,
      isActive: this.isActive,
      isLoading: this.isLoading
    };
    this.listeners.forEach(cb => cb(state));
  },

  validateCoords(coords) {
    if (!coords) return false;
    const { latitude, longitude } = coords;
    return (
      typeof latitude === 'number' &&
      typeof longitude === 'number' &&
      !isNaN(latitude) &&
      !isNaN(longitude) &&
      latitude !== 0 &&
      longitude !== 0 &&
      Math.abs(latitude) <= 90 &&
      Math.abs(longitude) <= 180
    );
  },

  announce(message, kind) {
    if (!message || this._announced === message) return;
    this._announced = message;
    if (kind === 'denied') {
      toast.error(message, { id: 'patrol-tracking-denied', duration: 6000 });
      return;
    }
    toast(message, { id: 'patrol-tracking-info', duration: 6000 });
  },

  async trackLocation(position) {
    // patrol_id is active_patrols.user_id. Route reads filter by the patrol start time.
    const effectivePatrolId = this.currentPatrolId;
    const userId = this.userId;

    if (!effectivePatrolId || !userId) {
      devWarn('Cannot track location: missing patrol_id (active session key) or user_id', {
        currentPatrolId: this.currentPatrolId,
        userId: this.userId,
      });
      return;
    }

    devLog('Tracking location', {
      patrol_id: effectivePatrolId,
      user_id: userId,
      latitude: position.coords.latitude,
      longitude: position.coords.longitude
    });

    const result = await submitPatrolPoint({
      patrolId: effectivePatrolId,
      userId,
      coords: position.coords,
      organizationId: getWorkingOrganizationId(),
      recordedAt: recordedAtFromFix(position.timestamp),
    });
    if (result === 'queued') devWarn('Location queued until the network returns');
    else devLog('Location saved to database', result);
  },

  start(options = {}) {
    // Runs before the already-active early return below, so a re-entrant
    // start() refreshes lastWatchOptions and _historyLimit for live handlers.
    applyWatchOptions(this, options);

    if (!this.userId) {
      console.error('❌ Cannot start GPS: userId is required');
      this.notify({ error: 'User ID required', isLoading: false });
      return;
    }

    devLog('GPS starting', { patrolId: this.currentPatrolId, userId: this.userId });

    if (!this.currentPatrolId) {
      this.notify({ isActive: false, isLoading: false });
      return;
    }

    if (this._releaseShared || this._releaseBackground || this._starting) {
      devLog('GPS already active', this.watchId);
      this.notify({ isActive: true, isLoading: false });
      return;
    }

    if (!navigator.geolocation && Capacitor.getPlatform() !== 'android') {
      this.notify({
        error: 'Geolocation not supported',
        isLoading: false,
        isActive: false
      });
      return;
    }

    const session = ++this._session;
    this._starting = true;
    void this._beginWatch(session, { historyLimit: this._historyLimit });
  },

  async _beginWatch(session, { historyLimit }) {
    try {
    this.notify({ isLoading: true });

    let plan = { mode: this._trackingMode || 'foreground' };
    if (!this._trackingMode) {
      plan = await chooseAndroidTrackingMode();
      if (session !== this._session || !this.currentPatrolId) return;
      this._trackingMode = plan.mode;
      if (plan.message) this.announce(plan.message, plan.mode);
    }
    if (plan.mode === 'denied') {
      this.hasPermission = false;
      this.notify({
        error: plan.message || friendlyTrackingMessage('denied'),
        isActive: false,
        isLoading: false,
      });
      return;
    }
    if (plan.mode === 'background') {
      const started = await this._startBackgroundSource(session, historyLimit);
      if (session !== this._session || !this.currentPatrolId) return;
      if (started) return;
      this._trackingMode = 'foreground';
      this.announce(backgroundStartFailedMessage(), 'foreground');
    }

    const allowed = await ensureNativeLocationPermission();
    if (session !== this._session || !this.currentPatrolId) return;
    if (!allowed) {
      this.hasPermission = false;
      this.notify({
        error: 'Location permission denied. Allow location for this app in system settings.',
        isActive: false,
        isLoading: false
      });
      return;
    }

    const handleError = (error) => {
      if (error.code === 1) {
        devWarn('Geolocation permission denied');
      } else {
        devLog('Geolocation error', error.code, error.message);
      }
      let errorMessage = 'Location error';
      switch (error.code) {
        case 1: errorMessage = 'Permission denied. Enable GPS.'; this.hasPermission = false; break;
        case 2: errorMessage = 'GPS signal lost.'; break;
        case 3: errorMessage = 'Request timed out.'; break;
        default: errorMessage = friendlyTrackingMessage('signal');
      }
      this.notify({ error: errorMessage, isActive: false, isLoading: false });
    };

    if (session !== this._session) return;
    this._releaseShared = sharedGeolocation.acquire({
      purpose: 'patrol',
      onPosition: (position) => {
        void this._acceptFix(position, historyLimit);
      },
      onError: handleError,
    });
    this.watchId = 1;
    this.isActive = true;
    devLog('GPS started via shared geolocation');
    } catch (err) {
      if (session !== this._session) return;
      devWarn('GPS start failed', err);
      this.notify({
        error: 'Could not start location tracking',
        isActive: false,
        isLoading: false,
      });
    } finally {
      if (session === this._session) this._starting = false;
    }
  },

  async _startBackgroundSource(session, historyLimit) {
    const handleSuccess = (position) => this._acceptFix(position, historyLimit);
    const started = await startBackgroundWatcher({
      onLocation: (position) => {
        void handleSuccess(position);
      },
      onError: () => {
        if (session !== this._session) return;
        devWarn('Background location update failed');
      },
    });
    if (session !== this._session || !this.currentPatrolId) {
      await stopBackgroundWatcher();
      return false;
    }
    if (!started) return false;
    this._releaseBackground = () => {
      void stopBackgroundWatcher();
    };
    this.watchId = 1;
    this.hasPermission = true;
    this.isActive = true;
    devLog('GPS started via Android background geolocation');
    this.notify({ error: null, isActive: true, isLoading: false });
    return true;
  },

  async _acceptFix(position, historyLimit) {
    const { latitude, longitude, accuracy, heading, speed } = position.coords;
    if (!this.validateCoords(position.coords)) {
      devWarn('Invalid coordinates', position.coords);
      return;
    }
    this.hasPermission = true;
    const newLocation = {
      lat: latitude,
      lng: longitude,
      accuracy: accuracy || 0,
      heading: heading || 0,
      speed: speed || 0,
      timestamp: new Date().toISOString()
    };
    const newHistory = trimHistoryForFix(
      this.history,
      newLocation,
      effectiveHistoryLimit(this, historyLimit)
    );
    this.notify({
      location: newLocation,
      history: newHistory,
      error: null,
      isActive: true,
      isLoading: false
    });
    const throttle = getGpsUploadThrottle();
    const now = Date.now();
    let shouldUpload = true;
    if (this.lastTrackUploadAt && this.lastTrackLat != null && this.lastTrackLng != null) {
      const dt = now - this.lastTrackUploadAt;
      const d = distanceMeters(this.lastTrackLat, this.lastTrackLng, latitude, longitude);
      if (dt < throttle.minIntervalMs && d < throttle.minDistanceM) shouldUpload = false;
    }
    if (!shouldUpload) return;
    this.lastTrackUploadAt = now;
    this.lastTrackLat = latitude;
    this.lastTrackLng = longitude;
    await this.trackLocation(position);
  },

  /** Stop watch only — keeps patrol/user ids for resume (e.g. web tab refresh path). */
  pauseWatch() {
    this._session += 1;
    this._starting = false;
    if (this._releaseShared) {
      this._releaseShared();
      this._releaseShared = null;
    }
    if (this._releaseBackground) {
      this._releaseBackground();
      this._releaseBackground = null;
    }
    if (this.watchId !== null || this.isActive) {
      devLog('GPS watch cleared');
      this.watchId = null;
      this.isActive = false;
      this.notify({ isActive: false });
    }
  },

  async stop() {
    cancelPendingRestart(this);
    this.pauseWatch();
    if (this._autoStopClear) {
      this._autoStopClear();
      this._autoStopClear = null;
    }
    await flushPatrolLocations();
    this._trackingMode = null;
    this._announced = null;
    this.currentPatrolId = null;
    this.userId = null;
    this.lastWatchOptions = null;
    this.lastTrackUploadAt = 0;
    this.lastTrackLat = null;
    this.lastTrackLng = null;
    // New patrol sessions must not inherit prior route distance / trail.
    this.history = [];
    this.location = null;
    this.notify({ isActive: false, history: [], location: null });
  },

  setupAutoStopTimer(durationMinutes = 150) {
    if (this._autoStopClear) {
      this._autoStopClear();
      this._autoStopClear = null;
    }
    const durationMs = durationMinutes * 60 * 1000;
    devLog(`Auto-stop timer set for ${durationMinutes} minutes`);
    const timer = setTimeout(() => {
      devLog('Auto-stop timer triggered — stopping GPS watch only');
      this._autoStopClear = null;
      this.stop();
    }, durationMs);
    this._autoStopClear = () => {
      clearTimeout(timer);
      devLog('Auto-stop timer cleared');
    };
    return this._autoStopClear;
  }
};

if (typeof window !== 'undefined') {
  installPatrolLocationFlushListeners();
  window.addEventListener('beforeunload', () => {
    if (Capacitor.isNativePlatform()) return;
    globalGPS.pauseWatch();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!globalGPS.hasPermission || globalGPS.isActive || !globalGPS.userId) return;
    devLog('Tab visible, restarting GPS');
    globalGPS.start(globalGPS.lastWatchOptions || {
      userId: globalGPS.userId,
      patrolId: globalGPS.currentPatrolId
    });
  });
}

/**
 * Starts the patrol GPS pipeline without a mounted hook (e.g. a patrol started from the car).
 * Same path as startTracking(); a second call while tracking is a no-op.
 */
export function startPatrolGps({ patrolId, userId }) {
  globalGPS.start({ patrolId, userId });
}

export function useGPSTracking(options = {}) {
  const [state, setState] = useState({
    location: globalGPS.location,
    history: globalGPS.history,
    error: globalGPS.error,
    isActive: globalGPS.isActive,
    isLoading: globalGPS.isLoading
  });

  const optionsRef = useRef(options);
  useLayoutEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const totalDistance = useMemo(() => {
    const pts = state.history || [];
    if (pts.length < 2) return 0;
    let m = 0;
    for (let i = 1; i < pts.length; i++) {
      m += distanceMeters(
        pts[i - 1].lat,
        pts[i - 1].lng,
        pts[i].lat,
        pts[i].lng
      );
    }
    return m / 1000;
  }, [state.history]);

  useEffect(() => {
    const unsubscribe = globalGPS.subscribe((newState) => {
      setState(newState);
    });
    // Do not start geolocation until startTracking() — avoids idle battery drain.
    return () => {
      unsubscribe();
    };
  }, []);

  const startTracking = useCallback(() => {
    globalGPS.start(optionsRef.current);
  }, []);

  const stopTracking = useCallback(() => {
    globalGPS.stop();
  }, []);

  const restartTracking = useCallback(() => {
    globalGPS.stop();
    scheduleRestart(globalGPS, optionsRef.current, 100);
  }, []);

  useEffect(() => {
    globalGPS.userId = options.userId ?? null;
    globalGPS.currentPatrolId =
      options.patrolId != null && options.patrolId !== '' ? options.patrolId : null;
    devLog('GPS IDs updated', {
      patrolId: globalGPS.currentPatrolId,
      userId: globalGPS.userId,
    });
  }, [options.patrolId, options.userId]);

  return {
    ...state,
    currentLocation: state.location,
    routePoints: state.history,
    totalDistance,
    isTracking: state.isActive,
    startTracking,
    stopTracking,
    restartTracking,
    setupAutoStopTimer: globalGPS.setupAutoStopTimer,
    hasPermission: globalGPS.hasPermission
  };
}

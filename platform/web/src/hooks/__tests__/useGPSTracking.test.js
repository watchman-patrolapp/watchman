import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyWatchOptions,
  effectiveHistoryLimit,
  trimHistoryForFix,
  scheduleRestart,
  cancelPendingRestart,
} from '../gpsWatchOptions.js';

// useGPSTracking.js uses extensionless Vite imports, so Node cannot load the
// hook module directly. These tests cover gpsWatchOptions.js — the exact
// helpers globalGPS.start() delegates to on every (including re-entrant) call,
// globalGPS._acceptFix uses for trimming, and globalGPS.stop() uses to cancel
// a pending restart.

function fakeGps() {
  return {
    userId: null,
    currentPatrolId: null,
    lastWatchOptions: null,
    _historyLimit: null,
    _restartTimeout: null,
    history: [],
    startCalls: [],
    start(options) {
      this.startCalls.push(options);
    },
    // Mirrors globalGPS.stop(): cancel any pending restart first.
    stop() {
      cancelPendingRestart(this);
    },
  };
}

const fix = (n) => ({ lat: n, lng: n });

test('re-entrant start() refreshes lastWatchOptions and the live historyLimit', () => {
  const gps = fakeGps();
  applyWatchOptions(gps, { userId: 'u1', patrolId: 'p1', historyLimit: 5 });
  assert.equal(gps.lastWatchOptions.historyLimit, 5);
  assert.equal(effectiveHistoryLimit(gps), 5);

  // Second start() while already tracking, with different options.
  applyWatchOptions(gps, { userId: 'u1', patrolId: 'p1', historyLimit: 2 });
  assert.deepEqual(gps.lastWatchOptions, {
    patrolId: 'p1',
    userId: 'u1',
    enableHighAccuracy: true,
    timeout: 10000,
    maximumAge: 0,
    historyLimit: 2,
  });
  assert.equal(gps._historyLimit, 2);
  assert.equal(effectiveHistoryLimit(gps), 2);
});

test('fixes after a re-entrant start() trim to the refreshed historyLimit, not the stale closure value', () => {
  const gps = fakeGps();
  applyWatchOptions(gps, { userId: 'u1', patrolId: 'p1', historyLimit: 5 });
  let history = [];
  for (let n = 1; n <= 5; n += 1) {
    history = trimHistoryForFix(history, fix(n), effectiveHistoryLimit(gps, 5));
  }
  assert.equal(history.length, 5);

  // Re-entrant start with a smaller limit: the already-running fix handler
  // must honour 2, even though it was created with the old limit of 5.
  applyWatchOptions(gps, { userId: 'u1', patrolId: 'p1', historyLimit: 2 });
  history = trimHistoryForFix(history, fix(6), effectiveHistoryLimit(gps, 5));
  assert.deepEqual(history, [fix(5), fix(6)]);
});

test('stop() cancels a pending restart timeout', async () => {
  const gps = fakeGps();
  scheduleRestart(gps, { userId: 'u1', patrolId: 'p1' }, 20);
  assert.notEqual(gps._restartTimeout, null);

  gps.stop();
  assert.equal(gps._restartTimeout, null);

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(gps.startCalls, []);
});

test('a pending restart still fires when stop() is not called', async () => {
  const gps = fakeGps();
  scheduleRestart(gps, { userId: 'u1', patrolId: 'p1' }, 10);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(gps.startCalls, [{ userId: 'u1', patrolId: 'p1' }]);
  assert.equal(gps._restartTimeout, null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWidgetEndPatrolGate,
  peekWidgetAction,
  resolveWidgetPatrolAction,
  setPendingWidgetAction,
  stripWidgetActionParams,
  takeWidgetAction,
} from '../widgetActions.js';

const ACTIVE = { activePatrol: true, canDoPatrolOps: true };
const IDLE = { activePatrol: false, canDoPatrolOps: true };

test('end-patrol deep link does NOT check out without explicit confirmation', () => {
  let checkOuts = 0;
  let patrolActive = true;
  const handleCheckOut = () => { checkOuts += 1; patrolActive = false; };
  const gate = createWidgetEndPatrolGate(handleCheckOut);

  const effect = gate.request('end-patrol', ACTIVE);

  assert.equal(effect, 'confirm-end-patrol');
  assert.equal(gate.isPending(), true);
  // The deep link alone must leave the patrol (and live tracking) untouched.
  assert.equal(checkOuts, 0);
  assert.equal(patrolActive, true);
});

test('confirming the widget end-patrol prompt invokes checkout exactly once', () => {
  let checkOuts = 0;
  const gate = createWidgetEndPatrolGate(() => { checkOuts += 1; });

  gate.request('end-patrol', ACTIVE);
  assert.equal(gate.confirm(), true);
  assert.equal(checkOuts, 1);
  assert.equal(gate.isPending(), false);

  // A second confirm (double tap / re-fire) must not check out again.
  assert.equal(gate.confirm(), false);
  assert.equal(checkOuts, 1);
});

test('cancelling the widget end-patrol prompt leaves the patrol active', () => {
  let checkOuts = 0;
  let patrolActive = true;
  const gate = createWidgetEndPatrolGate(() => { checkOuts += 1; patrolActive = false; });

  gate.request('end-patrol', ACTIVE);
  assert.equal(gate.cancel(), true);

  assert.equal(checkOuts, 0);
  assert.equal(patrolActive, true);
  assert.equal(gate.isPending(), false);
  // Nothing remains armed, so a later confirm cannot end the patrol either.
  assert.equal(gate.confirm(), false);
  assert.equal(checkOuts, 0);
  assert.equal(patrolActive, true);
});

test('resolveWidgetPatrolAction only confirms end-patrol for an active patrol the user may end', () => {
  assert.equal(resolveWidgetPatrolAction('end-patrol', ACTIVE), 'confirm-end-patrol');
  assert.equal(resolveWidgetPatrolAction('end-patrol', IDLE), 'ignore');
  assert.equal(
    resolveWidgetPatrolAction('end-patrol', { activePatrol: true, canDoPatrolOps: false }),
    'ignore'
  );
  assert.equal(resolveWidgetPatrolAction('start-patrol', IDLE), 'start-patrol');
  assert.equal(resolveWidgetPatrolAction('start-patrol', ACTIVE), 'ignore');
  assert.equal(resolveWidgetPatrolAction('sos', ACTIVE), 'ignore');
  assert.equal(resolveWidgetPatrolAction(null, ACTIVE), 'ignore');
});

test('start-patrol never arms the end-patrol gate', () => {
  let checkOuts = 0;
  const gate = createWidgetEndPatrolGate(() => { checkOuts += 1; });

  assert.equal(gate.request('start-patrol', IDLE), 'start-patrol');
  assert.equal(gate.isPending(), false);
  assert.equal(gate.confirm(), false);
  assert.equal(checkOuts, 0);
});

test('a taken widget action cannot re-fire end-patrol on reload', () => {
  setPendingWidgetAction('end-patrol');
  assert.equal(peekWidgetAction(), 'end-patrol');
  assert.equal(takeWidgetAction(), 'end-patrol');
  assert.equal(peekWidgetAction(), null);
  assert.equal(takeWidgetAction(), null);
});

test('stripWidgetActionParams removes widget action query/hash but keeps other params', () => {
  assert.equal(
    stripWidgetActionParams('https://app.example/dashboard?action=end-patrol&room=patrol'),
    'https://app.example/dashboard?room=patrol'
  );
  assert.equal(
    stripWidgetActionParams('https://app.example/dashboard?widgetAction=start-patrol'),
    'https://app.example/dashboard'
  );
  assert.equal(
    stripWidgetActionParams('https://app.example/dashboard#end-patrol'),
    'https://app.example/dashboard'
  );
  assert.equal(
    stripWidgetActionParams('https://app.example/dashboard?room=patrol#section'),
    'https://app.example/dashboard?room=patrol#section'
  );
  // Unrelated action values are left alone.
  assert.equal(
    stripWidgetActionParams('https://app.example/dashboard?action=refresh'),
    'https://app.example/dashboard?action=refresh'
  );
});

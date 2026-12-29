import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAlerts, emptyMemory } from './alerts.js';

const R1 = 1_000_000_000;
const R2 = R1 + 5 * 3_600_000;

function state(five, { reset = R1, week = 10, budgets = [], queue = [] } = {}) {
  return {
    warnPercent: 75,
    latest: { ok: true, windows: [
      { key: 'five_hour', label: '5-hour', percent: five, resetsAt: reset },
      { key: 'seven_day', label: 'Weekly', percent: week, resetsAt: R1 + 1e9 },
    ] },
    budgets,
    queue,
  };
}

test('warn then danger, once each per window', () => {
  const m = emptyMemory();
  assert.deepEqual(decideAlerts(state(50), m, R1 - 1000), []);
  const a = decideAlerts(state(80), m, R1 - 1000);
  assert.equal(a.length, 1);
  assert.equal(a[0].severity, 'warning');
  assert.deepEqual(decideAlerts(state(82), m, R1 - 1000), []);
  const b = decideAlerts(state(95), m, R1 - 1000);
  assert.equal(b[0].severity, 'error');
  assert.equal(b[0].persistent, true);
  assert.deepEqual(decideAlerts(state(96), m, R1 - 1000), []);
});

test('jumping straight to danger raises only the danger alert', () => {
  const m = emptyMemory();
  const a = decideAlerts(state(92), m, 0);
  assert.deepEqual(a.map((x) => x.severity), ['error']);
});

test('a reset after a high window is announced', () => {
  const m = emptyMemory();
  decideAlerts(state(85), m, 0);
  const a = decideAlerts(state(2, { reset: R2 }), m, 0);
  assert.ok(a.some((x) => x.id === 'reset'));
  // a reset after a quiet window is not
  const m2 = emptyMemory();
  decideAlerts(state(20), m2, 0);
  assert.equal(decideAlerts(state(1, { reset: R2 }), m2, 0).length, 0);
});

test('budget and auto-pause alerts', () => {
  const m = emptyMemory();
  const a = decideAlerts(state(40, {
    budgets: [{ taskId: 't1', name: 'Recipe app', budget: 30, used: 31, over: true, action: 'pause' }],
    queue: [{ sessionId: 's1', label: 'fix bug', reason: 'task budget', at: 5 }, { sessionId: 's2', label: 'x', reason: 'paused by you', at: 6 }],
  }), m, 0);
  assert.deepEqual(a.map((x) => x.id), ['budget-t1', 'paused-s1']);
});

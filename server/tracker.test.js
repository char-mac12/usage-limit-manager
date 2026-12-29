import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, normalizeState, boardSnapshot, recordFetch, forecast, view, headroom, ADHOC } from './tracker.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-29T10:00:00Z');
const RESET = T0 + 3 * HOUR; // 2h into a 5h window at T0

function fetched(five, { fiveReset = RESET, week = 20, weekReset = T0 + 3 * 24 * HOUR } = {}) {
  return {
    ok: true,
    windows: [
      { key: 'five_hour', label: '5-hour', windowMs: 5 * HOUR, percent: five, resetsAt: fiveReset },
      { key: 'seven_day', label: 'Weekly', windowMs: 7 * 24 * HOUR, percent: week, resetsAt: weekReset },
    ],
  };
}

function graph(cards, assignments = {}, tasks = []) {
  return {
    sessions: Object.entries(cards).map(([sessionId, usd]) => ({ sessionId, usd, label: `L-${sessionId}`, agent: 'claude' })),
    tasks: { tasks, assignments },
  };
}

test('boardSnapshot keeps Claude cards only and maps tasks', () => {
  const g = graph({ a: 1 }, { a: 't1' }, [{ id: 't1', name: 'Recipe app' }]);
  g.sessions.push({ sessionId: 'x', usd: 5, agent: 'codex' });
  const b = boardSnapshot(g);
  assert.deepEqual(Object.keys(b.cards), ['a']);
  assert.equal(b.cards.a.taskId, 't1');
  assert.equal(b.taskNames.t1, 'Recipe app');
  assert.equal(boardSnapshot(graph({ z: 1 })).cards.z.taskId, ADHOC);
});

test('first sight of a window is untracked; later rises split by spend', () => {
  const s = emptyState();
  recordFetch(s, fetched(10), boardSnapshot(graph({ a: 1, b: 1 })), T0);
  assert.equal(s.buckets.five_hour.untracked, 10);
  // a spends $3, b spends $1 while the limit rises 8 points
  recordFetch(s, fetched(18), boardSnapshot(graph({ a: 4, b: 2 })), T0 + 2 * MIN);
  assert.equal(Math.round(s.buckets.five_hour.byCard.a * 10) / 10, 6);
  assert.equal(Math.round(s.buckets.five_hour.byCard.b * 10) / 10, 2);
  assert.equal(s.buckets.five_hour.outside, 0);
});

test('a rise with no spend on the board is booked outside Agent Wrangler', () => {
  const s = emptyState();
  recordFetch(s, fetched(10), boardSnapshot(graph({ a: 1 })), T0);
  recordFetch(s, fetched(15), boardSnapshot(graph({ a: 1 })), T0 + 2 * MIN);
  assert.equal(s.buckets.five_hour.outside, 5);
});

test('a /cleared card (spend went down) counts its new spend', () => {
  const s = emptyState();
  recordFetch(s, fetched(10), boardSnapshot(graph({ a: 5, b: 1 })), T0);
  recordFetch(s, fetched(14), boardSnapshot(graph({ a: 1, b: 2 })), T0 + 2 * MIN);
  // a's counter restarted at $1, b spent $1: an even split
  assert.equal(s.buckets.five_hour.byCard.a, 2);
  assert.equal(s.buckets.five_hour.byCard.b, 2);
});

test('a failed fetch keeps the last windows, marked stale, and books nothing', () => {
  const s = emptyState();
  recordFetch(s, fetched(10), boardSnapshot(graph({ a: 1 })), T0);
  recordFetch(s, { ok: false, error: 'boom' }, boardSnapshot(graph({ a: 3 })), T0 + 2 * MIN);
  assert.equal(s.latest.ok, false);
  assert.equal(s.latest.stale, true);
  assert.equal(s.latest.windows.length, 2);
  // spend during the outage is attributed at the next success
  recordFetch(s, fetched(16), boardSnapshot(graph({ a: 3 })), T0 + 4 * MIN);
  assert.equal(s.buckets.five_hour.byCard.a, 6);
});

test('a new 5-hour window closes the old one into history by task', () => {
  const s = emptyState();
  const g1 = graph({ a: 1, b: 1 }, { a: 't1' }, [{ id: 't1', name: 'Recipe app' }]);
  recordFetch(s, fetched(0), boardSnapshot(g1), T0);
  recordFetch(s, fetched(100), boardSnapshot(graph({ a: 4, b: 2 }, { a: 't1' }, [{ id: 't1', name: 'Recipe app' }])), T0 + HOUR);
  recordFetch(s, fetched(3, { fiveReset: RESET + 5 * HOUR }), boardSnapshot(graph({ a: 4, b: 2 }, { a: 't1' })), RESET + MIN);
  assert.equal(s.history.length, 1);
  const h = s.history[0];
  assert.equal(h.hit, true);
  assert.equal(h.peak, 100);
  assert.equal(Math.round(h.byTask.t1), 75);
  assert.equal(Math.round(h.byTask[ADHOC]), 25);
  assert.equal(h.top[0].label, 'L-a');
  // the new window starts fresh
  assert.equal(s.buckets.five_hour.untracked, 3);
  assert.deepEqual(s.buckets.five_hour.byCard, {});
});

test('small reset-time wobble is the same window', () => {
  const s = emptyState();
  recordFetch(s, fetched(10), boardSnapshot(graph({ a: 1 })), T0);
  recordFetch(s, fetched(12, { fiveReset: RESET + 900 }), boardSnapshot(graph({ a: 2 })), T0 + 2 * MIN);
  assert.equal(s.history.length, 0);
  assert.equal(s.buckets.five_hour.byCard.a, 2);
});

test('forecast uses the recent rate for the 5-hour window', () => {
  const s = emptyState();
  const b = boardSnapshot(graph({}));
  recordFetch(s, fetched(40), b, T0);
  recordFetch(s, fetched(50), b, T0 + 10 * MIN); // 60%/hour
  const fc = forecast(s, 'five_hour', T0 + 10 * MIN);
  assert.equal(fc.basis, 'recent');
  assert.equal(fc.ratePerHour, 60);
  assert.equal(fc.pace, 'over');
  // 50 points left at 1%/min = 50 minutes
  assert.equal(fc.hitsAt, T0 + 60 * MIN);
});

test('forecast falls back to the window average and reads ok when slow', () => {
  const s = emptyState();
  recordFetch(s, fetched(10), boardSnapshot(graph({})), T0);
  const fc = forecast(s, 'five_hour', T0);
  assert.equal(fc.basis, 'window');
  // 10% in 2h → 5%/h, 3h left → 25% at reset
  assert.equal(fc.projectedAtReset, 25);
  assert.equal(fc.hitsAt, null);
  assert.equal(fc.pace, 'ok');
});

test('headroom verdicts', () => {
  const mk = (percent, projectedAtReset, pace) => ({ key: 'five_hour', percent, projectedAtReset, pace, resetsAt: RESET });
  assert.equal(headroom({ five_hour: mk(20, 40, 'ok'), seven_day: null }).verdict, 'room');
  assert.equal(headroom({ five_hour: mk(60, 85, 'tight'), seven_day: null }).verdict, 'tight');
  assert.equal(headroom({ five_hour: mk(70, 120, 'over'), seven_day: null }).verdict, 'wait');
  assert.equal(headroom({ five_hour: null, seven_day: null }).verdict, 'unknown');
});

test('view groups the window by task and exposes card shares', () => {
  const s = emptyState();
  const tasks = [{ id: 't1', name: 'Recipe app' }];
  recordFetch(s, fetched(10), boardSnapshot(graph({ a: 1, b: 1 }, { a: 't1' }, tasks)), T0);
  recordFetch(s, fetched(20), boardSnapshot(graph({ a: 2, b: 2 }, { a: 't1' }, tasks)), T0 + 2 * MIN);
  const v = view(s, boardSnapshot(graph({}, {}, tasks)), T0 + 2 * MIN);
  assert.deepEqual(v.thisWindow.tasks.map((t) => [t.name, t.pct]).sort(), [['Recipe app', 5], ['Unassigned', 5]]);
  assert.equal(v.cardShare.a, 5);
  assert.equal(v.thisWindow.untracked, 10);
});

test('normalizeState survives junk', () => {
  assert.deepEqual(normalizeState(null), emptyState());
  assert.deepEqual(normalizeState({ samples: 'x', buckets: { five_hour: { resetsAt: 'no' } } }).buckets.five_hour, null);
  const s = normalizeState(JSON.parse(JSON.stringify((() => {
    const st = emptyState();
    recordFetch(st, fetched(10), boardSnapshot(graph({ a: 1 })), T0);
    return st;
  })())));
  assert.equal(s.buckets.five_hour.lastPct, 10);
});

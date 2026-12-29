import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyState, boardSnapshot, recordFetch, view, liveBurn, setBudget, budgetStatus, pausesDue, resumesDue, modelFamily, ADHOC,
} from './tracker.js';
import { spendSummary } from './value.js';
import { pauseCard, resumeQueued, RESUME_TEXT, autoPausePercent } from './manifest.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-29T10:00:00Z');
const RESET = T0 + 3 * HOUR;

function fetched(five, { fiveReset = RESET, week = 20, weekReset = T0 + 3 * 24 * HOUR } = {}) {
  return {
    ok: true,
    windows: [
      { key: 'five_hour', label: '5-hour', windowMs: 5 * HOUR, percent: five, resetsAt: fiveReset },
      { key: 'seven_day', label: 'Weekly', windowMs: 7 * 24 * HOUR, percent: week, resetsAt: weekReset },
    ],
  };
}

// cards: { id: { usd, model?, status?, task? } }
function board(cards, tasks = [{ id: 't1', name: 'Recipe app' }]) {
  const assignments = {};
  const sessions = Object.entries(cards).map(([sessionId, c]) => {
    if (c.task) assignments[sessionId] = c.task;
    return { sessionId, usd: c.usd, label: `L-${sessionId}`, agent: 'claude', currentModel: c.model || 'claude-opus-5-5', status: c.status || 'idle' };
  });
  return boardSnapshot({ sessions, tasks: { tasks, assignments } });
}

test('modelFamily', () => {
  assert.equal(modelFamily('claude-opus-5-5'), 'Opus');
  assert.equal(modelFamily('claude-sonnet-5-5'), 'Sonnet');
  assert.equal(modelFamily(null), 'Unknown');
});

test('rises are split by model too', () => {
  const s = emptyState();
  recordFetch(s, fetched(0), board({ a: { usd: 0 }, b: { usd: 0, model: 'claude-sonnet-5-5' } }), T0);
  recordFetch(s, fetched(10), board({ a: { usd: 3 }, b: { usd: 1, model: 'claude-sonnet-5-5' } }), T0 + 2 * MIN);
  assert.equal(s.buckets.five_hour.byModel.Opus, 7.5);
  assert.equal(s.buckets.five_hour.byModel.Sonnet, 2.5);
  const v = view(s, board({}), T0 + 2 * MIN);
  assert.deepEqual(v.thisWindow.models.map((m) => m.name), ['Opus', 'Sonnet']);
});

test('hourly heatmap data and window series are recorded', () => {
  const s = emptyState();
  recordFetch(s, fetched(0), board({ a: { usd: 0 } }), T0);
  recordFetch(s, fetched(4), board({ a: { usd: 1 } }), T0 + 2 * MIN);
  recordFetch(s, fetched(6), board({ a: { usd: 1 } }), T0 + 4 * MIN);
  assert.equal(s.hourly[T0], 6);
  const v = view(s, board({}), T0 + 4 * MIN);
  assert.deepEqual(v.series.map((p) => p.pct), [0, 4, 6]);
  assert.deepEqual(v.hourly, [{ t: T0, pct: 6 }]);
});

test('live burn ranks working and recently-spending sessions by rate', () => {
  const s = emptyState();
  recordFetch(s, fetched(0), board({ a: { usd: 0 }, b: { usd: 0 }, c: { usd: 0 } }), T0);
  recordFetch(s, fetched(10), board({ a: { usd: 4 }, b: { usd: 1 }, c: { usd: 0 } }), T0 + 10 * MIN);
  const rows = liveBurn(s, board({ a: { usd: 4, status: 'working' }, b: { usd: 1 }, c: { usd: 0, status: 'working' } }), T0 + 10 * MIN);
  assert.deepEqual(rows.map((r) => r.sessionId), ['a', 'b', 'c']);
  // a used 8 points over 10 minutes → 48/h
  assert.equal(rows[0].ratePerHour, 48);
  assert.equal(rows[2].ratePerHour, 0);
  assert.equal(rows[2].working, true);
});

test('budgets: validation, status and pause selection', () => {
  const s = emptyState();
  assert.equal(setBudget(s, 't1', 0, 'warn').ok, false);
  assert.equal(setBudget(s, 't1', 30, 'nope').ok, false);
  assert.equal(setBudget(s, 't1', 30, 'pause').ok, true);
  recordFetch(s, fetched(0), board({ a: { usd: 0, task: 't1' }, b: { usd: 0 } }), T0);
  recordFetch(s, fetched(40), board({ a: { usd: 3, task: 't1' }, b: { usd: 1 } }), T0 + 2 * MIN);
  const status = budgetStatus(s, {});
  assert.equal(status[0].used, 30);
  assert.equal(status[0].over, true);
  const now = board({ a: { usd: 3, task: 't1', status: 'working' }, b: { usd: 1, status: 'working' } });
  assert.deepEqual(pausesDue(s, now), [{ sessionId: 'a', reason: 'task budget' }]);
  // auto-pause level catches everything working
  assert.deepEqual(pausesDue(s, now, { autoPausePercent: 40 }).map((p) => p.sessionId).sort(), ['a', 'b']);
  // a queued card isn't picked again
  s.queue.a = { at: T0, reason: 'task budget' };
  assert.deepEqual(pausesDue(s, now).map((p) => p.sessionId), []);
  // clearing removes it
  assert.equal(setBudget(s, 't1', '', 'warn').ok, true);
  assert.deepEqual(s.budgets, {});
});

test('resumes wait while the weekly limit is spent', () => {
  const s = emptyState();
  s.queue = { a: { at: T0, reason: 'x' } };
  recordFetch(s, fetched(0, { week: 100 }), board({}), T0);
  assert.deepEqual(resumesDue(s), []);
  recordFetch(s, fetched(0, { week: 50 }), board({}), T0 + MIN);
  assert.deepEqual(resumesDue(s), ['a']);
});

test('a 5-hour reset is reported, the first sighting is not', () => {
  const s = emptyState();
  assert.equal(recordFetch(s, fetched(50), board({}), T0).fiveHourReset, false);
  assert.equal(recordFetch(s, fetched(1, { fiveReset: RESET + 5 * HOUR }), board({}), RESET + MIN).fiveHourReset, true);
});

function fakeHost() {
  const calls = { interrupt: [], deliver: [], log: [] };
  return {
    calls,
    sessions: { interrupt: async (id) => { calls.interrupt.push(id); return true; } },
    deliver: async (id, text) => { calls.deliver.push([id, text]); return { ok: true }; },
    log: (m) => calls.log.push(m),
  };
}

test('pauseCard interrupts only working sessions and queues once', async () => {
  const host = fakeHost();
  const s = emptyState();
  const b = board({ a: { usd: 1, status: 'working' }, b: { usd: 1, status: 'idle' } });
  assert.deepEqual(await pauseCard(host, s, b, 'a', 'test', T0), { ok: true, interrupted: true });
  assert.deepEqual(await pauseCard(host, s, b, 'a', 'test', T0), { ok: true, already: true });
  assert.deepEqual(await pauseCard(host, s, b, 'b', 'test', T0), { ok: true, interrupted: false });
  assert.deepEqual(host.calls.interrupt, ['a']);
  assert.deepEqual(Object.keys(s.queue).sort(), ['a', 'b']);
  assert.equal((await pauseCard(host, s, b, 'zz', 'test', T0)).ok, false);
});

test('resumeQueued wakes idle sessions and drops the rest', async () => {
  const host = fakeHost();
  const s = emptyState();
  s.queue = { a: { at: T0 }, b: { at: T0 }, gone: { at: T0 } };
  const woke = await resumeQueued(host, s, board({ a: { usd: 1, status: 'idle' }, b: { usd: 1, status: 'working' } }));
  assert.deepEqual(woke, ['a']);
  assert.deepEqual(host.calls.deliver, [['a', RESUME_TEXT]]);
  assert.deepEqual(s.queue, {});
});

test('autoPausePercent: empty is off', () => {
  assert.equal(autoPausePercent(''), null);
  assert.equal(autoPausePercent(undefined), null);
  assert.equal(autoPausePercent(90), 90);
  assert.equal(autoPausePercent(500), null);
});

test('spendSummary sums this month and the last 30 days', () => {
  const rows = [
    { cardId: 'a', days: { '2026-12-01': { usd: 10 }, '2026-12-29': { usd: 5, estimatedUsd: 1 }, '2026-11-20': { usd: 100 } } },
    { cardId: 'b', days: { '2026-12-15': { usd: 2.5 } } },
  ];
  const sp = spendSummary(rows, new Date('2026-12-29T12:00:00Z'));
  assert.equal(sp.month, '2026-12');
  assert.equal(sp.monthUsd, 17.5);
  // 30 days back from 12-29 is 11-30: 11-20 is out
  assert.equal(sp.last30Usd, 17.5);
  assert.equal(sp.estimatedUsd, 1);
});

test('view lists the week\'s hungriest sessions', () => {
  const s = emptyState();
  recordFetch(s, fetched(0, { week: 10 }), board({ a: { usd: 0, task: 't1' }, b: { usd: 0 } }), T0);
  recordFetch(s, fetched(5, { week: 14 }), board({ a: { usd: 3, task: 't1' }, b: { usd: 1 } }), T0 + 2 * MIN);
  const v = view(s, board({ a: { usd: 3, task: 't1' } }), T0 + 2 * MIN);
  assert.deepEqual(v.weekTop.map((r) => [r.sessionId, r.pct, r.task, r.onBoard]), [['a', 3, 'Recipe app', true], ['b', 1, 'Unassigned', false]]);
  assert.equal(ADHOC, 'adhoc');
});

import { forecast } from './tracker.js';

test('no alarming forecast in the first 30 minutes of a window', () => {
  const s = emptyState();
  const start = RESET - 5 * HOUR;
  recordFetch(s, fetched(1), board({}), start + 2 * MIN);
  recordFetch(s, fetched(5), board({}), start + 14 * MIN);
  const fc = forecast(s, 'five_hour', start + 14 * MIN);
  assert.equal(fc.early, true);
  assert.equal(fc.hitsAt, null);
  assert.equal(fc.pace, 'ok');
});

import { weekWindows } from './tracker.js';

test('weekWindows lists the last 7 days of windows plus the open one', () => {
  const s = emptyState();
  const tasks = [{ id: 't1', name: 'Recipe app' }];
  recordFetch(s, fetched(0), board({ a: { usd: 0, task: 't1' } }, tasks), T0);
  recordFetch(s, fetched(60), board({ a: { usd: 2, task: 't1' } }, tasks), T0 + HOUR);
  // the window closes and a new one opens
  recordFetch(s, fetched(5, { fiveReset: RESET + 5 * HOUR }), board({ a: { usd: 2, task: 't1' } }, tasks), RESET + MIN);
  const ww = weekWindows(s, board({}, tasks), RESET + 2 * MIN);
  assert.equal(ww.length, 2);
  assert.equal(ww[0].open, false);
  assert.equal(ww[0].start, RESET - 5 * HOUR);
  assert.equal(ww[0].peak, 60);
  assert.deepEqual(ww[0].tasks.map((t) => [t.name, t.pct]), [['Recipe app', 60]]);
  assert.equal(ww[1].open, true);
  assert.equal(ww[1].peak, 5);
  // a week later the closed one has dropped off
  assert.equal(weekWindows(s, board({}, tasks), RESET + 8 * 24 * HOUR).filter((x) => !x.open).length, 0);
});

test('the weekly series is thinned and kept to the current week', () => {
  const s = emptyState();
  recordFetch(s, fetched(0, { week: 10 }), board({}), T0);
  recordFetch(s, fetched(0, { week: 10.2 }), board({}), T0 + 2 * MIN); // no move: skipped
  recordFetch(s, fetched(0, { week: 12 }), board({}), T0 + 4 * MIN); // moved: kept
  recordFetch(s, fetched(0, { week: 12.1 }), board({}), T0 + 40 * MIN); // half an hour on: kept
  const v = view(s, board({}), T0 + 40 * MIN);
  assert.deepEqual(v.weekSeries.map((p) => p.pct), [10, 12, 12.1]);
  // a new week starts a new series
  recordFetch(s, fetched(0, { week: 1, weekReset: T0 + 10 * 24 * HOUR }), board({}), T0 + 41 * MIN);
  assert.deepEqual(view(s, board({}), T0 + 41 * MIN).weekSeries.map((p) => p.pct), [1]);
});

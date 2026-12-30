import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spendBetween, backfillUntracked } from './backfill.js';
import { emptyState, recordFetch, trackedSince } from './tracker.js';

const H = 3_600_000;
const D0 = Date.parse('2026-12-27T00:00:00Z'); // Sunday

const rows = [
  { cardId: 'a', days: { '2026-12-27': { usd: 24 }, '2026-12-28': { usd: 10 }, '2026-12-29': { usd: 100 } } },
  { cardId: 'b', days: { '2026-12-28': { usd: 30 } } },
  { cardId: 'gone', days: { '2026-12-28': { usd: 20 } } },
  { cardId: 'late', days: { '2026-12-30': { usd: 50 } } },
];

test('spendBetween prorates days that only partly overlap', () => {
  // Sunday 21:00 to Tuesday 06:00: 3h of Sunday, all of Monday, 6h of Tuesday.
  const s = spendBetween(rows, D0 + 21 * H, D0 + 30 * H + 24 * H);
  assert.equal(s.a, 24 * 3 / 24 + 10 + 100 * 6 / 24);
  assert.equal(s.b, 30);
  assert.equal(s.gone, 20);
  assert.equal(s.late, undefined);
  assert.deepEqual(spendBetween(rows, 10, 5), {});
});

test('backfillUntracked spreads untracked use over tasks by pre-tracking spend', () => {
  const share = { tasks: [{ taskId: 't1', name: 'One', pct: 4, sessions: [{ sessionId: 'a', label: 'A', pct: 4 }] }], outside: 0, untracked: 30, models: [] };
  const cards = { a: { taskId: 't1', label: 'A' }, b: { taskId: 't2', label: 'B' } };
  const out = backfillUntracked(share, { rows, from: D0 + 24 * H, to: D0 + 48 * H, cards, taskName: (id) => ({ t2: 'Two' })[id] || id });
  // Monday: a 10, b 30, gone 20 → 60 in all.
  assert.equal(out.untracked, 0);
  assert.equal(out.estimatedUntracked, 30);
  const by = Object.fromEntries(out.tasks.map((t) => [t.name, t]));
  assert.equal(by.Two.pct, 15);
  assert.equal(by.Two.estimated, 15);
  assert.equal(by.One.pct, 9);
  assert.equal(by.One.sessions[0].estimated, true);
  assert.equal(by['Archived sessions'].pct, 10);
  assert.deepEqual(out.tasks.map((t) => t.name), ['Two', 'Archived sessions', 'One']);
});

test('backfillUntracked leaves the share alone with nothing to go on', () => {
  const share = { tasks: [], outside: 0, untracked: 30, models: [] };
  assert.equal(backfillUntracked(share, { rows: [], from: 0, to: 1 }), share);
  const none = { tasks: [], outside: 0, untracked: 0, models: [] };
  assert.equal(backfillUntracked(none, { rows, from: D0, to: D0 + 48 * H }), none);
});

test('trackedSince records when a window was first seen, with a fallback for old state', () => {
  const s = emptyState();
  const win = (pct) => ({ ok: true, windows: [{ key: 'seven_day', label: 'Weekly', windowMs: 168 * H, percent: pct, resetsAt: D0 + 168 * H }] });
  recordFetch(s, win(20), { cards: {}, taskNames: {} }, D0 + 40 * H);
  assert.equal(trackedSince(s, 'seven_day'), D0 + 40 * H);
  delete s.buckets.seven_day.since;
  s.hourly = { [D0 - 5 * H]: 1, [D0 + 41 * H]: 2, [D0 + 45 * H]: 1 };
  assert.equal(trackedSince(s, 'seven_day'), D0 + 41 * H);
  assert.equal(trackedSince(emptyState(), 'seven_day'), null);
});

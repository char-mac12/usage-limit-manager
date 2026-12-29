import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskTotals, limitsWorth, weekSummary } from './week.js';

const H = 3_600_000;
const w = (start, peak, tasks, extra = {}) => ({ start, end: start + 5 * H, peak, hit: peak >= 100, open: false, tasks, outside: 0, untracked: 0, ...extra });

test('taskTotals sums each task across windows, tasks first', () => {
  const t = taskTotals([
    w(0, 80, [{ name: 'Recipes', pct: 60 }, { name: 'Crypto', pct: 10 }], { outside: 5 }),
    w(10 * H, 100, [{ name: 'Recipes', pct: 80 }]),
  ]);
  assert.deepEqual(t.map((x) => [x.name, x.pct, x.windows]), [['Recipes', 140, 2], ['Crypto', 10, 1], ['Outside Agent Wrangler', 5, 1]]);
});

test('limitsWorth', () => {
  assert.equal(limitsWorth(140), "1.4 limits' worth");
  assert.equal(limitsWorth(100), "1.0 limit's worth");
  assert.equal(limitsWorth(5), '5% of a limit');
});

test('weekSummary', () => {
  assert.match(weekSummary([]), /No 5-hour windows/);
  const s = weekSummary([w(0, 80, []), w(10 * H, 100, []), { ...w(30 * H, 20, []), open: true }], 31 * H);
  assert.match(s, /^3 windows · 1 hit the limit · average peak 90%/);
});

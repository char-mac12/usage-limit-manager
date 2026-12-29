import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration, toneFor, elapsedFraction, forecastText, pct } from './format.js';

const MIN = 60_000;

test('formatDuration', () => {
  assert.equal(formatDuration(0), 'now');
  assert.equal(formatDuration(30_000), '<1m');
  assert.equal(formatDuration(12 * MIN), '12m');
  assert.equal(formatDuration(208 * MIN), '3h 28m');
  assert.equal(formatDuration(52 * 60 * MIN), '2d 4h');
});

test('toneFor respects the warning level', () => {
  assert.equal(toneFor(50, 75), 'ok');
  assert.equal(toneFor(60, 50), 'warn');
  assert.equal(toneFor(95, 75), 'danger');
});

test('elapsedFraction', () => {
  assert.equal(elapsedFraction(100, 1050, 1000), 0.5);
  assert.equal(elapsedFraction(100, null, 1000), null);
});

test('forecastText', () => {
  const now = 0;
  assert.match(forecastText({ percent: 100, resetsAt: 60 * MIN }, now), /Limit reached/);
  assert.match(forecastText({ percent: 50, resetsAt: 120 * MIN, hitsAt: 60 * MIN, ratePerHour: 50 }, now), /run out around .*1h before it resets/);
  assert.match(forecastText({ percent: 10, resetsAt: 60 * MIN, hitsAt: null, ratePerHour: 5, projectedAtReset: 15 }, now), /about 15% by reset/);
  assert.equal(forecastText({ percent: 10, resetsAt: 60 * MIN, hitsAt: null, ratePerHour: 0 }, now), 'Not moving right now.');
});

test('pct', () => {
  assert.equal(pct(0.4), '<1%');
  assert.equal(pct(12.6), '13%');
  assert.equal(pct(null), '–');
});

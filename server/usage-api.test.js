import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage, fetchUsage } from './usage-api.js';

test('parseUsage keeps the known windows and skips missing ones', () => {
  const w = parseUsage({
    five_hour: { utilization: 42, resets_at: '2026-12-29T15:00:00Z' },
    seven_day: null,
    something_new: { utilization: 1 },
  });
  assert.equal(w.length, 1);
  assert.equal(w[0].key, 'five_hour');
  assert.equal(w[0].percent, 42);
  assert.equal(w[0].resetsAt, Date.parse('2026-12-29T15:00:00Z'));
});

test('fetchUsage reports a missing login without fetching', async () => {
  let called = false;
  const res = await fetchUsage({ creds: async () => null, fetchImpl: async () => { called = true; } });
  assert.equal(res.ok, false);
  assert.equal(called, false);
});

test('fetchUsage reports an expired login', async () => {
  const res = await fetchUsage({ now: 10, creds: async () => ({ accessToken: 't', expiresAt: 5 }), fetchImpl: async () => { throw new Error('no'); } });
  assert.match(res.error, /expired/);
});

test('fetchUsage handles 429 with Retry-After', async () => {
  const res = await fetchUsage({
    creds: async () => ({ accessToken: 't', expiresAt: null }),
    fetchImpl: async () => ({ status: 429, ok: false, headers: { get: () => '30' } }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.retryAfterMs, 30_000);
});

test('fetchUsage parses a good answer', async () => {
  const res = await fetchUsage({
    creds: async () => ({ accessToken: 't', expiresAt: null }),
    fetchImpl: async (url, opts) => {
      assert.equal(opts.headers.Authorization, 'Bearer t');
      assert.match(url, /^https:\/\/api\.anthropic\.com\//);
      return { status: 200, ok: true, json: async () => ({ five_hour: { utilization: 5, resets_at: '2026-12-29T15:00:00Z' }, seven_day: { utilization: 9, resets_at: '2027-01-01T00:00:00Z' } }) };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.windows.length, 2);
});

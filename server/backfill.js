// Use from before tracking started can't be measured directly, but Agent
// Wrangler records what every session spent each (UTC) day. This splits a
// window's "before tracking started" share between the sessions in proportion
// to what each spent in that stretch, and marks those parts as estimates.

const DAY = 24 * 3_600_000;
const round1 = (n) => Math.round(n * 10) / 10;
export const ARCHIVED = 'archived';

// What each card spent in [from, to), from host.usage.byCard() rows. A day
// that only partly overlaps counts in proportion to the overlap.
export function spendBetween(rows, from, to) {
  const out = {};
  if (!(to > from)) return out;
  for (const r of rows || []) {
    let sum = 0;
    for (const [date, cell] of Object.entries(r?.days || {})) {
      const start = Date.parse(`${date}T00:00:00Z`);
      if (!Number.isFinite(start)) continue;
      const overlap = Math.min(to, start + DAY) - Math.max(from, start);
      if (overlap > 0) sum += (cell?.usd || 0) * (overlap / DAY);
    }
    if (sum > 0) out[r.cardId] = (out[r.cardId] || 0) + sum;
  }
  return out;
}

// `share` is a shareList() result. Returns a copy with `untracked` spread over
// tasks and sessions (each part flagged `estimated`), or `share` unchanged when
// there's nothing to go on.
export function backfillUntracked(share, { rows, from, to, cards = {}, taskName = (id) => id }) {
  if (!share || !(share.untracked > 0)) return share;
  const spent = spendBetween(rows, from, to);
  const total = Object.values(spent).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return share;
  const tasks = new Map(share.tasks.map((t) => [t.taskId, { ...t, sessions: t.sessions.map((s) => ({ ...s })) }]));
  for (const [id, usd] of Object.entries(spent)) {
    const pct = share.untracked * (usd / total);
    const meta = cards[id];
    const taskId = meta ? meta.taskId || 'adhoc' : ARCHIVED;
    if (!tasks.has(taskId)) tasks.set(taskId, { taskId, name: meta ? taskName(taskId) : 'Archived sessions', pct: 0, sessions: [] });
    const t = tasks.get(taskId);
    t.pct += pct;
    t.estimated = round1((t.estimated || 0) + pct);
    const label = meta?.label || 'an archived session';
    const s = t.sessions.find((x) => x.sessionId === id);
    if (s) { s.pct += pct; s.estimated = true; } else t.sessions.push({ sessionId: id, label, pct, estimated: true });
  }
  const out = [...tasks.values()]
    .map((t) => ({ ...t, pct: round1(t.pct), sessions: t.sessions.map((s) => ({ ...s, pct: round1(s.pct) })).sort((a, b) => b.pct - a.pct) }))
    .filter((t) => t.pct > 0 || t.sessions.length)
    .sort((a, b) => b.pct - a.pct);
  return { ...share, tasks: out, untracked: 0, estimatedUntracked: round1(share.untracked), estimatedFrom: from, estimatedTo: to };
}

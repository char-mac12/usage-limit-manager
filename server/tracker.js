// The bookkeeping: every usage fetch becomes a sample, each rise in a window's
// percentage is shared out between the Claude cards whose spend rose over the
// same interval, and a closed 5-hour window is folded into history.
//
// The usage figure is the account's, so it also moves when you use Claude
// outside Agent Wrangler (claude.ai, another machine). A rise with no card
// spending anything is booked to "outside"; a rise while cards were spending is
// shared between them by how much each spent. That makes every per-card figure
// an estimate, and the UI says so.
//
// Everything here is pure over a plain, JSON-serialisable state object, so the
// store can persist it as is and tests can drive it with fixed clocks.

export const ADHOC = 'adhoc';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// resets_at can wobble by a little between fetches; a bigger move is a new window.
const SAME_WINDOW_MS = 2 * MINUTE;
// Samples kept for burn-rate maths.
const SAMPLE_KEEP_MS = 6 * HOUR;
// The 5-hour forecast uses the recent rate, over at least this much time.
const RECENT_MS = 30 * MINUTE;
const RECENT_MIN_SPAN_MS = 5 * MINUTE;
const MAX_HISTORY = 400;
const MAX_WEEKS = 12;

export function emptyState() {
  return {
    version: 1,
    latest: null,
    samples: [],
    buckets: { five_hour: null, seven_day: null },
    cards: {},
    taskNames: {},
    history: [],
    weeks: [],
  };
}

// A state read from disk, repaired to the current shape so a hand-edited or
// older file can't break a sweep.
export function normalizeState(raw) {
  const s = emptyState();
  if (!raw || typeof raw !== 'object') return s;
  if (raw.latest && typeof raw.latest === 'object') s.latest = raw.latest;
  if (Array.isArray(raw.samples)) s.samples = raw.samples.filter((x) => x && Number.isFinite(x.t));
  for (const key of Object.keys(s.buckets)) {
    const b = raw.buckets?.[key];
    if (b && typeof b === 'object' && Number.isFinite(b.resetsAt)) s.buckets[key] = { byCard: {}, lastUsd: {}, outside: 0, untracked: 0, ...b };
  }
  if (raw.cards && typeof raw.cards === 'object') s.cards = raw.cards;
  if (raw.taskNames && typeof raw.taskNames === 'object') s.taskNames = raw.taskNames;
  if (Array.isArray(raw.history)) s.history = raw.history;
  if (Array.isArray(raw.weeks)) s.weeks = raw.weeks;
  return s;
}

// What we need from the board graph: each Claude card's spend, label and task.
export function boardSnapshot(graph) {
  const assignments = graph?.tasks?.assignments || {};
  const cards = {};
  for (const s of graph?.sessions || []) {
    if (!s?.sessionId || s.agent !== 'claude') continue;
    cards[s.sessionId] = {
      usd: typeof s.usd === 'number' && Number.isFinite(s.usd) ? s.usd : 0,
      label: s.label || s.sessionId.slice(0, 8),
      taskId: assignments[s.sessionId] || ADHOC,
    };
  }
  const taskNames = {};
  for (const t of graph?.tasks?.tasks || []) if (t?.id) taskNames[t.id] = t.name || t.id;
  return { cards, taskNames };
}

// How much each card spent since the last sample. A card whose spend went down
// was /cleared or forked: its counter restarted, so all of its spend is new.
function spendDeltas(lastUsd, cards) {
  const out = {};
  let total = 0;
  for (const [id, c] of Object.entries(cards)) {
    const prev = lastUsd[id];
    if (prev == null) continue; // first sight: no interval to measure yet
    const d = c.usd >= prev ? c.usd - prev : c.usd;
    if (d > 0) { out[id] = d; total += d; }
  }
  return { out, total };
}

function usdMap(cards) {
  return Object.fromEntries(Object.entries(cards).map(([id, c]) => [id, c.usd]));
}

function sum(obj) {
  return Object.values(obj).reduce((a, b) => a + b, 0);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

// Fold one card map into per-task totals.
function byTask(byCard, cardsMeta) {
  const out = {};
  for (const [id, pct] of Object.entries(byCard)) {
    const task = cardsMeta[id]?.taskId || ADHOC;
    out[task] = (out[task] || 0) + pct;
  }
  return out;
}

function closeFiveHour(state, bucket) {
  const used = sum(bucket.byCard) + bucket.outside;
  if (bucket.peak <= 0 && used <= 0) return;
  const top = Object.entries(bucket.byCard)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id, pct]) => ({ label: state.cards[id]?.label || id.slice(0, 8), pct: round1(pct) }));
  const tasks = Object.fromEntries(Object.entries(byTask(bucket.byCard, state.cards)).map(([k, v]) => [k, round1(v)]));
  state.history.push({
    resetsAt: bucket.resetsAt,
    peak: round1(bucket.peak),
    hit: bucket.peak >= 100,
    byTask: tasks,
    top,
    outside: round1(bucket.outside),
    untracked: round1(bucket.untracked),
  });
  if (state.history.length > MAX_HISTORY) state.history.splice(0, state.history.length - MAX_HISTORY);
}

function closeWeek(state, bucket) {
  if (bucket.peak <= 0) return;
  state.weeks.push({ resetsAt: bucket.resetsAt, peak: round1(bucket.peak), hit: bucket.peak >= 100 });
  if (state.weeks.length > MAX_WEEKS) state.weeks.splice(0, state.weeks.length - MAX_WEEKS);
}

// Book one window's movement since the last sample.
function advanceBucket(state, key, win, board) {
  let bucket = state.buckets[key];
  const isNew = !bucket || win.resetsAt == null || Math.abs(bucket.resetsAt - win.resetsAt) > SAME_WINDOW_MS;
  if (isNew) {
    if (bucket) (key === 'five_hour' ? closeFiveHour : closeWeek)(state, bucket);
    // Whatever was used before we first saw this window can't be attributed.
    bucket = {
      resetsAt: win.resetsAt,
      byCard: {},
      outside: 0,
      untracked: win.percent,
      lastPct: win.percent,
      peak: win.percent,
      lastUsd: usdMap(board.cards),
    };
    state.buckets[key] = bucket;
    return;
  }
  const rise = win.percent - bucket.lastPct;
  const { out, total } = spendDeltas(bucket.lastUsd, board.cards);
  if (rise > 0) {
    if (total > 0) {
      for (const [id, d] of Object.entries(out)) bucket.byCard[id] = (bucket.byCard[id] || 0) + rise * (d / total);
    } else {
      bucket.outside += rise;
    }
  }
  bucket.lastPct = win.percent;
  bucket.peak = Math.max(bucket.peak, win.percent);
  // Keep the newest spend for every card we can see; forget cards that are gone.
  bucket.lastUsd = usdMap(board.cards);
}

// Apply one fetch result. `board` is boardSnapshot() of the newest graph.
export function recordFetch(state, res, board, now) {
  if (!res.ok) {
    const prev = state.latest;
    state.latest = {
      ok: false,
      error: res.error,
      windows: prev?.windows || [],
      fetchedAt: prev?.fetchedAt ?? null,
      stale: Boolean(prev?.windows?.length),
    };
    return state;
  }
  state.latest = { ok: true, windows: res.windows, fetchedAt: now };
  for (const [id, c] of Object.entries(board.cards)) state.cards[id] = { label: c.label, taskId: c.taskId };
  Object.assign(state.taskNames, board.taskNames);
  for (const win of res.windows) if (win.key in state.buckets) advanceBucket(state, win.key, win, board);

  const five = res.windows.find((w) => w.key === 'five_hour');
  const week = res.windows.find((w) => w.key === 'seven_day');
  state.samples.push({ t: now, five: five?.percent ?? null, fiveReset: five?.resetsAt ?? null, week: week?.percent ?? null });
  state.samples = state.samples.filter((x) => now - x.t <= SAMPLE_KEEP_MS);

  // Card labels are only needed while a live bucket still refers to them.
  const live = new Set();
  for (const b of Object.values(state.buckets)) if (b) for (const id of Object.keys(b.byCard)) live.add(id);
  for (const id of Object.keys(board.cards)) live.add(id);
  for (const id of Object.keys(state.cards)) if (!live.has(id)) delete state.cards[id];

  const cutoff = now - 30 * 24 * HOUR;
  state.history = state.history.filter((h) => h.resetsAt >= cutoff);
  return state;
}

// Where a window is heading: the rate it's being used at, what it will read at
// reset, and when it would hit 100% if that's before the reset.
export function forecast(state, key, now) {
  const win = state.latest?.windows?.find((w) => w.key === key);
  if (!win || win.resetsAt == null) return null;
  const left = Math.max(0, win.resetsAt - now);
  const elapsed = Math.max(0, win.windowMs - left);
  let ratePerMs = elapsed > 0 ? win.percent / elapsed : 0;
  let basis = 'window';
  if (key === 'five_hour') {
    const recent = state.samples.filter((x) => x.five != null && x.fiveReset != null
      && Math.abs(x.fiveReset - win.resetsAt) <= SAME_WINDOW_MS && now - x.t <= RECENT_MS);
    if (recent.length >= 2) {
      const first = recent[0];
      const last = recent[recent.length - 1];
      const span = last.t - first.t;
      if (span >= RECENT_MIN_SPAN_MS) {
        ratePerMs = Math.max(0, (last.five - first.five) / span);
        basis = 'recent';
      }
    }
  }
  const projected = win.percent + ratePerMs * left;
  const hitsAt = win.percent >= 100 ? now
    : ratePerMs > 0 && projected >= 100 ? now + (100 - win.percent) / ratePerMs : null;
  const pace = win.percent >= 100 || projected >= 100 ? 'over' : projected >= 80 ? 'tight' : 'ok';
  return {
    key,
    percent: win.percent,
    resetsAt: win.resetsAt,
    ratePerHour: round1(ratePerMs * HOUR),
    projectedAtReset: round1(projected),
    hitsAt,
    pace,
    basis,
  };
}

function shareList(bucket, state, names) {
  if (!bucket) return { tasks: [], outside: 0, untracked: 0 };
  const groups = new Map();
  for (const [id, pct] of Object.entries(bucket.byCard)) {
    const meta = state.cards[id];
    const taskId = meta?.taskId || ADHOC;
    if (!groups.has(taskId)) groups.set(taskId, { taskId, name: taskId === ADHOC ? 'Unassigned' : (names[taskId] || state.taskNames[taskId] || 'Archived task'), pct: 0, sessions: [] });
    const g = groups.get(taskId);
    g.pct += pct;
    g.sessions.push({ sessionId: id, label: meta?.label || id.slice(0, 8), pct: round1(pct) });
  }
  const tasks = [...groups.values()]
    .map((g) => ({ ...g, pct: round1(g.pct), sessions: g.sessions.sort((a, b) => b.pct - a.pct) }))
    .sort((a, b) => b.pct - a.pct);
  return { tasks, outside: round1(bucket.outside), untracked: round1(bucket.untracked) };
}

// What the board draws and the agent tool reports.
export function view(state, board, now) {
  const five = state.buckets.five_hour;
  const cardShare = {};
  if (five) for (const [id, pct] of Object.entries(five.byCard)) cardShare[id] = round1(pct);
  return {
    latest: state.latest,
    forecast: { five_hour: forecast(state, 'five_hour', now), seven_day: forecast(state, 'seven_day', now) },
    thisWindow: shareList(five, state, board.taskNames),
    thisWeek: shareList(state.buckets.seven_day, state, board.taskNames),
    cardShare,
    history: state.history.slice(-60).map((h) => ({
      ...h,
      tasks: Object.entries(h.byTask).map(([id, pct]) => ({ name: id === ADHOC ? 'Unassigned' : (board.taskNames[id] || state.taskNames[id] || 'Archived task'), pct })).sort((a, b) => b.pct - a.pct),
    })),
    weeks: state.weeks,
  };
}

// The one-word answer to "is there room for a big job right now?".
export function headroom(fc) {
  const five = fc.five_hour;
  const week = fc.seven_day;
  if (!five && !week) return { verdict: 'unknown', reason: 'No usage figures yet.' };
  const worst = [five, week].filter(Boolean).sort((a, b) => b.projectedAtReset - a.projectedAtReset)[0];
  const name = worst.key === 'five_hour' ? '5-hour' : 'weekly';
  if (worst.percent >= 95 || worst.pace === 'over') {
    return { verdict: 'wait', reason: `The ${name} limit is at ${Math.round(worst.percent)}% and on course to run out before it resets. Hold big jobs until ${new Date(worst.resetsAt).toISOString()}.` };
  }
  if (worst.pace === 'tight' || worst.percent >= 75) {
    return { verdict: 'tight', reason: `The ${name} limit is at ${Math.round(worst.percent)}%, projected ${Math.round(worst.projectedAtReset)}% at reset. Small jobs are fine; avoid fanning out sub-agents.` };
  }
  return { verdict: 'room', reason: `Projected ${Math.round(worst.projectedAtReset)}% of the ${name} limit at reset. There is room for a big job.` };
}

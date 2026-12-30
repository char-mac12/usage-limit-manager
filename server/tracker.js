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
const DAY = 24 * HOUR;
// resets_at can wobble by a little between fetches; a bigger move is a new window.
const SAME_WINDOW_MS = 2 * MINUTE;
// Samples kept for burn-rate maths and the window chart (a whole 5h window).
const SAMPLE_KEEP_MS = 6 * HOUR;
// The 5-hour forecast uses the recent rate, over at least this much time.
const RECENT_MS = 30 * MINUTE;
const RECENT_MIN_SPAN_MS = 10 * MINUTE;
// Before this much of a window has passed, a rate is mostly noise: a single
// burst right after a reset would "run out" an hour later.
const EARLY_MS = { five_hour: 30 * MINUTE, seven_day: 12 * HOUR };
// Per-card attribution kept for "live burn".
const LIVE_MS = 15 * MINUTE;
const HOURLY_KEEP_MS = 28 * DAY;
const MAX_HISTORY = 400;
const MAX_WEEKS = 12;

export const BUDGET_ACTIONS = ['warn', 'pause'];

export function emptyState() {
  return {
    version: 2,
    latest: null,
    samples: [],
    buckets: { five_hour: null, seven_day: null },
    cards: {},
    taskNames: {},
    history: [],
    weeks: [],
    // [{ t, byCard: { id: pct } }]: recent attributed rises, for live burn.
    recent: [],
    // { hourStartMs: pct }: 5-hour-limit rises per clock hour, for the heatmap.
    hourly: {},
    // { cardId: { at, label, reason, taskId } }: sessions paused until the next reset.
    queue: {},
    // { taskId: { pct, action } }: a task's ceiling as a share of one 5-hour window.
    budgets: {},
    // [{ t, pct, reset }]: the weekly limit over time, thinned to a point every
    // half hour (or on a move of a point or more), for the weekly chart.
    weekSeries: [],
  };
}

function bucketShape(b) {
  return { byCard: {}, byModel: {}, lastUsd: {}, outside: 0, untracked: 0, ...b };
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
    if (b && typeof b === 'object' && Number.isFinite(b.resetsAt)) s.buckets[key] = bucketShape(b);
  }
  for (const key of ['cards', 'taskNames', 'hourly', 'queue', 'budgets']) {
    if (raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key])) s[key] = raw[key];
  }
  for (const key of ['history', 'weeks', 'recent', 'weekSeries']) {
    if (Array.isArray(raw[key])) s[key] = raw[key];
  }
  return s;
}

// "claude-opus-5-5" → "Opus". Unknown ids keep their own name.
export function modelFamily(id) {
  const m = String(id || '').toLowerCase();
  for (const fam of ['opus', 'sonnet', 'haiku', 'fable']) if (m.includes(fam)) return fam[0].toUpperCase() + fam.slice(1);
  return id ? String(id) : 'Unknown';
}

// What we need from the board graph: each Claude card's spend, label, task,
// model and status.
export function boardSnapshot(graph) {
  const assignments = graph?.tasks?.assignments || {};
  const cards = {};
  for (const s of graph?.sessions || []) {
    if (!s?.sessionId || s.agent !== 'claude') continue;
    cards[s.sessionId] = {
      usd: typeof s.usd === 'number' && Number.isFinite(s.usd) ? s.usd : 0,
      label: s.label || s.sessionId.slice(0, 8),
      taskId: assignments[s.sessionId] || ADHOC,
      model: modelFamily(s.currentModel || s.model),
      status: s.status || null,
      cwd: s.cwd || null,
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

export function round1(n) {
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

// Book one window's movement since the last sample. Returns { reset, shares }:
// whether a window we already knew rolled over, and this interval's per-card rise.
function advanceBucket(state, key, win, board, now) {
  let bucket = state.buckets[key];
  const isNew = !bucket || win.resetsAt == null || Math.abs(bucket.resetsAt - win.resetsAt) > SAME_WINDOW_MS;
  if (isNew) {
    if (bucket) (key === 'five_hour' ? closeFiveHour : closeWeek)(state, bucket);
    // Whatever was used before we first saw this window can't be attributed.
    state.buckets[key] = bucketShape({
      resetsAt: win.resetsAt,
      since: now,
      untracked: win.percent,
      lastPct: win.percent,
      peak: win.percent,
      lastUsd: usdMap(board.cards),
    });
    return { reset: Boolean(bucket), shares: {}, rise: 0 };
  }
  const rise = win.percent - bucket.lastPct;
  const { out, total } = spendDeltas(bucket.lastUsd, board.cards);
  const shares = {};
  if (rise > 0) {
    if (total > 0) {
      for (const [id, d] of Object.entries(out)) {
        const share = rise * (d / total);
        shares[id] = share;
        bucket.byCard[id] = (bucket.byCard[id] || 0) + share;
        const model = board.cards[id]?.model || 'Unknown';
        bucket.byModel[model] = (bucket.byModel[model] || 0) + share;
      }
    } else {
      bucket.outside += rise;
    }
  }
  bucket.lastPct = win.percent;
  bucket.peak = Math.max(bucket.peak, win.percent);
  // Keep the newest spend for every card we can see; forget cards that are gone.
  bucket.lastUsd = usdMap(board.cards);
  return { reset: false, shares, rise: Math.max(0, rise) };
}

// Apply one fetch result. `board` is boardSnapshot() of the newest graph.
// Returns { fiveHourReset, weekReset } so the caller can resume queued sessions.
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
    return { fiveHourReset: false, weekReset: false };
  }
  state.latest = { ok: true, windows: res.windows, fetchedAt: now };
  for (const [id, c] of Object.entries(board.cards)) state.cards[id] = { label: c.label, taskId: c.taskId, model: c.model };
  Object.assign(state.taskNames, board.taskNames);
  // The interval this fetch's rises cover starts at the previous sample.
  const prevT = state.samples.length ? state.samples[state.samples.length - 1].t : null;
  let fiveHourReset = false;
  let weekReset = false;
  for (const win of res.windows) {
    if (!(win.key in state.buckets)) continue;
    const r = advanceBucket(state, win.key, win, board, now);
    if (win.key === 'seven_day') weekReset = r.reset;
    if (win.key !== 'five_hour') continue;
    fiveHourReset = r.reset;
    if (Object.keys(r.shares).length) state.recent.push({ t: now, from: prevT ?? now, byCard: r.shares });
    if (r.rise > 0) {
      const hour = Math.floor(now / HOUR) * HOUR;
      state.hourly[hour] = round1((state.hourly[hour] || 0) + r.rise);
    }
  }

  const five = res.windows.find((w) => w.key === 'five_hour');
  const week = res.windows.find((w) => w.key === 'seven_day');
  state.samples.push({ t: now, five: five?.percent ?? null, fiveReset: five?.resetsAt ?? null, week: week?.percent ?? null });
  state.samples = state.samples.filter((x) => now - x.t <= SAMPLE_KEEP_MS);
  if (week) {
    const last = state.weekSeries[state.weekSeries.length - 1];
    const moved = !last || Math.abs(week.percent - last.pct) >= 1 || last.reset == null || Math.abs((week.resetsAt ?? 0) - last.reset) > SAME_WINDOW_MS;
    if (moved || now - last.t >= 30 * MINUTE) state.weekSeries.push({ t: now, pct: week.percent, reset: week.resetsAt ?? null });
    state.weekSeries = state.weekSeries.filter((x) => now - x.t <= 8 * DAY);
  }
  state.recent = state.recent.filter((x) => now - x.t <= LIVE_MS);
  for (const h of Object.keys(state.hourly)) if (now - Number(h) > HOURLY_KEEP_MS) delete state.hourly[h];

  // Card labels are only needed while something still refers to them.
  const live = new Set([...Object.keys(board.cards), ...Object.keys(state.queue)]);
  for (const b of Object.values(state.buckets)) if (b) for (const id of Object.keys(b.byCard)) live.add(id);
  for (const id of Object.keys(state.cards)) if (!live.has(id)) delete state.cards[id];

  const cutoff = now - 30 * DAY;
  state.history = state.history.filter((h) => h.resetsAt >= cutoff);
  return { fiveHourReset, weekReset };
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
  const early = elapsed < (EARLY_MS[key] || 0) && win.percent < 80;
  const projected = win.percent + ratePerMs * left;
  const hitsAt = win.percent >= 100 ? now
    : !early && ratePerMs > 0 && projected >= 100 ? now + (100 - win.percent) / ratePerMs : null;
  const pace = win.percent >= 100 ? 'over'
    : early ? (win.percent >= 60 ? 'tight' : 'ok')
      : projected >= 100 ? 'over' : projected >= 80 ? 'tight' : 'ok';
  return {
    key,
    percent: win.percent,
    resetsAt: win.resetsAt,
    windowMs: win.windowMs,
    ratePerHour: round1(ratePerMs * HOUR),
    projectedAtReset: round1(projected),
    hitsAt,
    pace,
    basis,
    early,
  };
}

export function taskName(id, names, state) {
  return id === ADHOC ? 'Unassigned' : (names[id] || state.taskNames[id] || 'Archived task');
}

function shareList(bucket, state, names) {
  if (!bucket) return { tasks: [], outside: 0, untracked: 0, models: [] };
  const groups = new Map();
  for (const [id, pct] of Object.entries(bucket.byCard)) {
    const meta = state.cards[id];
    const taskId = meta?.taskId || ADHOC;
    if (!groups.has(taskId)) groups.set(taskId, { taskId, name: taskName(taskId, names, state), pct: 0, sessions: [] });
    const g = groups.get(taskId);
    g.pct += pct;
    g.sessions.push({ sessionId: id, label: meta?.label || id.slice(0, 8), pct: round1(pct) });
  }
  const tasks = [...groups.values()]
    .map((g) => ({ ...g, pct: round1(g.pct), sessions: g.sessions.sort((a, b) => b.pct - a.pct) }))
    .sort((a, b) => b.pct - a.pct);
  const models = Object.entries(bucket.byModel || {})
    .map(([name, pct]) => ({ name, pct: round1(pct) }))
    .filter((m) => m.pct > 0)
    .sort((a, b) => b.pct - a.pct);
  return { tasks, outside: round1(bucket.outside), untracked: round1(bucket.untracked), models };
}

// When tracking of a window began. Buckets made before this was recorded
// fall back to the first hour the extension saw a rise in that window.
export function trackedSince(state, key) {
  const b = state.buckets[key];
  if (!b) return null;
  if (Number.isFinite(b.since)) return b.since;
  const win = state.latest?.windows?.find((w) => w.key === key);
  const start = (b.resetsAt ?? 0) - (win?.windowMs ?? (key === 'five_hour' ? 5 : 168) * 3_600_000);
  const hours = Object.keys(state.hourly || {}).map(Number).filter((h) => h >= start).sort((a, b) => a - b);
  return hours.length ? hours[0] : null;
}

// Each card's share of the limit per hour over the last few minutes, for the
// sessions that are working now or used anything recently.
export function liveBurn(state, board, now) {
  const totals = {};
  let first = now;
  for (const r of state.recent) {
    if (now - r.t > LIVE_MS) continue;
    first = Math.min(first, Math.max(now - LIVE_MS, r.from ?? r.t));
    for (const [id, pct] of Object.entries(r.byCard)) totals[id] = (totals[id] || 0) + pct;
  }
  // Rate over the period we have data for, at least 5 minutes so one sample doesn't spike it.
  const spanH = Math.max(5 * MINUTE, now - first) / HOUR;
  const rows = [];
  for (const [id, c] of Object.entries(board.cards)) {
    const used = totals[id] || 0;
    if (c.status !== 'working' && used <= 0) continue;
    rows.push({
      sessionId: id,
      label: c.label,
      task: taskName(c.taskId, board.taskNames, state),
      model: c.model,
      working: c.status === 'working',
      ratePerHour: round1(used / spanH),
      queued: Boolean(state.queue[id]),
    });
  }
  return rows.sort((a, b) => b.ratePerHour - a.ratePerHour || Number(b.working) - Number(a.working));
}

// The 5-hour window's samples as chart points.
function windowSeries(state, five) {
  if (!five?.resetsAt) return [];
  return state.samples
    .filter((x) => x.five != null && x.fiveReset != null && Math.abs(x.fiveReset - five.resetsAt) <= SAME_WINDOW_MS)
    .map((x) => ({ t: x.t, pct: x.five }));
}

// The current weekly window's points.
function weekSeriesFor(state) {
  const week = state.latest?.windows?.find((w) => w.key === 'seven_day');
  if (!week?.resetsAt) return [];
  return state.weekSeries
    .filter((x) => x.reset != null && Math.abs(x.reset - week.resetsAt) <= SAME_WINDOW_MS)
    .map((x) => ({ t: x.t, pct: x.pct }));
}

// Each task's use of the current 5-hour window against its budget.
export function budgetStatus(state, names) {
  const five = state.buckets.five_hour;
  const used = five ? byTask(five.byCard, state.cards) : {};
  return Object.entries(state.budgets).map(([taskId, b]) => ({
    taskId,
    name: taskName(taskId, names, state),
    budget: b.pct,
    action: b.action,
    used: round1(used[taskId] || 0),
    over: (used[taskId] || 0) >= b.pct,
  }));
}

// What the board draws and the agent tool reports.
export function view(state, board, now) {
  const five = state.buckets.five_hour;
  const cardShare = {};
  if (five) for (const [id, pct] of Object.entries(five.byCard)) cardShare[id] = round1(pct);
  const fiveWin = state.latest?.windows?.find((w) => w.key === 'five_hour');
  const weekTop = Object.entries(state.buckets.seven_day?.byCard || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, pct]) => ({
      sessionId: id,
      label: board.cards[id]?.label || state.cards[id]?.label || id.slice(0, 8),
      task: taskName(board.cards[id]?.taskId || state.cards[id]?.taskId || ADHOC, board.taskNames, state),
      onBoard: Boolean(board.cards[id]),
      pct: round1(pct),
    }));
  return {
    latest: state.latest,
    forecast: { five_hour: forecast(state, 'five_hour', now), seven_day: forecast(state, 'seven_day', now) },
    thisWindow: shareList(five, state, board.taskNames),
    thisWeek: shareList(state.buckets.seven_day, state, board.taskNames),
    cardShare,
    series: windowSeries(state, fiveWin),
    weekSeries: weekSeriesFor(state),
    live: liveBurn(state, board, now),
    weekTop,
    hourly: Object.entries(state.hourly).map(([t, pct]) => ({ t: Number(t), pct })),
    queue: Object.entries(state.queue).map(([sessionId, q]) => ({ sessionId, ...q, onBoard: Boolean(board.cards[sessionId]) })),
    budgets: budgetStatus(state, board.taskNames),
    history: state.history.slice(-60).map((h) => ({
      ...h,
      tasks: Object.entries(h.byTask).map(([id, pct]) => ({ name: taskName(id, board.taskNames, state), pct })).sort((a, b) => b.pct - a.pct),
    })),
    weeks: state.weeks,
    weekWindows: weekWindows(state, board, now),
  };
}

// The last 7 days of 5-hour windows, closed and current, placed in time.
export function weekWindows(state, board, now) {
  const WINDOW = 5 * HOUR;
  const since = now - 7 * DAY;
  const out = [];
  for (const h of state.history) {
    if (h.resetsAt < since) continue;
    out.push({
      start: h.resetsAt - WINDOW,
      end: h.resetsAt,
      peak: h.peak,
      hit: h.hit,
      open: false,
      tasks: Object.entries(h.byTask).map(([id, pct]) => ({ taskId: id, name: taskName(id, board.taskNames, state), pct })).sort((a, b) => b.pct - a.pct),
      outside: h.outside || 0,
      untracked: h.untracked || 0,
    });
  }
  const five = state.buckets.five_hour;
  if (five && five.resetsAt > now - WINDOW) {
    out.push({
      start: five.resetsAt - WINDOW,
      end: five.resetsAt,
      peak: round1(five.peak),
      hit: five.peak >= 100,
      open: true,
      tasks: Object.entries(byTask(five.byCard, state.cards)).map(([id, pct]) => ({ taskId: id, name: taskName(id, board.taskNames, state), pct: round1(pct) })).sort((a, b) => b.pct - a.pct),
      outside: round1(five.outside),
      untracked: round1(five.untracked),
    });
  }
  return out.sort((a, b) => a.start - b.start);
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

// ---- Pausing and budgets -----------------------------------------------------

export function setBudget(state, taskId, pct, action) {
  if (typeof taskId !== 'string' || !taskId) return { ok: false, error: 'taskId is required' };
  if (pct == null || pct === '') {
    delete state.budgets[taskId];
    return { ok: true };
  }
  const n = Number(pct);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return { ok: false, error: 'budget must be between 1 and 100 percent' };
  if (!BUDGET_ACTIONS.includes(action)) return { ok: false, error: `action must be one of ${BUDGET_ACTIONS.join(', ')}` };
  state.budgets[taskId] = { pct: Math.round(n), action };
  return { ok: true };
}

export function enqueue(state, sessionId, meta, now, reason) {
  if (state.queue[sessionId]) return false;
  state.queue[sessionId] = { at: now, reason, label: meta?.label || sessionId.slice(0, 8), taskId: meta?.taskId || ADHOC };
  return true;
}

// Which cards a sweep should pause now: working sessions of tasks over a
// "pause" budget, and every working session once the 5-hour limit passes the
// auto-pause level (if set). A card already queued is left alone, so each is
// interrupted at most once per window.
export function pausesDue(state, board, { autoPausePercent } = {}) {
  const due = new Map();
  const five = state.latest?.windows?.find((w) => w.key === 'five_hour');
  const overTasks = new Set(budgetStatus(state, board.taskNames).filter((b) => b.over && b.action === 'pause').map((b) => b.taskId));
  const global = Number.isFinite(autoPausePercent) && five && five.percent >= autoPausePercent;
  for (const [id, c] of Object.entries(board.cards)) {
    if (c.status !== 'working' || state.queue[id]) continue;
    if (overTasks.has(c.taskId)) due.set(id, 'task budget');
    else if (global) due.set(id, `5-hour limit at ${Math.round(five.percent)}%`);
  }
  return [...due.entries()].map(([sessionId, reason]) => ({ sessionId, reason }));
}

// Queued cards to wake after a 5-hour reset. If the weekly limit is spent, a
// 5-hour reset doesn't help, so they stay queued.
export function resumesDue(state) {
  const week = state.latest?.windows?.find((w) => w.key === 'seven_day');
  if (week && week.percent >= 100) return [];
  return Object.keys(state.queue);
}

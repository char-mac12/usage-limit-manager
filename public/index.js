// The board half: a Usage view in the rail (meters, window chart, live burn with
// pause controls, who used the window, budgets, model split, heatmap, history,
// value meter), a badge once a limit passes the warning level, alerts in the
// board's toast stack, and a pill on each Claude card with its estimated share
// of the 5-hour window. Everything reads this extension's own state
// (api.state()), which the deck half publishes on every rebuild. Every string
// goes in through textContent.
import { formatDuration, toneFor, elapsedFraction, forecastText, ago, pct, clock, money, multiple } from './format.js';
import { windowChart, heatmap } from './charts.js';
import { decideAlerts, emptyMemory } from './alerts.js';
import { weekTimeline, weekSummary, taskTotalsList } from './week.js';

const STATE_KEY = 'usageLimitManager';
const VIEW_ID = 'usage';
const PILL_MIN_PCT = 0.5;
const MEMORY_KEY = 'usage-limit-manager:alerts';

const ICON = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function button(text, cls, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
  return b;
}

function stateOf(api) {
  return api?.state?.()?.[STATE_KEY] || null;
}

function windowOf(s, key) {
  return s?.latest?.windows?.find((w) => w.key === key) || null;
}

async function act(api, name, args, b) {
  if (b) b.disabled = true;
  const res = await api.act(`usage-limit-manager-${name}`, args);
  if (b) b.disabled = false;
  if (!res?.ok) api.ui?.toast?.({ severity: 'error', text: 'Usage Limit Manager', detail: res?.error?.message || 'That didn\'t work.' });
  return res;
}

// ---- Sections ----------------------------------------------------------------

function meter(win, fc, s, now) {
  const root = el('div', `ulm-card ulm-meter tone-${toneFor(win.percent, s.warnPercent)}`);
  const head = el('div', 'ulm-meter-head');
  head.append(el('span', 'ulm-meter-label', `${win.label} limit`), el('span', 'ulm-meter-pct', pct(win.percent)));
  const track = el('div', 'ulm-track');
  const fill = el('div', 'ulm-fill');
  fill.style.width = `${Math.min(100, win.percent)}%`;
  track.append(fill);
  const elapsed = elapsedFraction(win.windowMs, win.resetsAt, now);
  if (elapsed != null) {
    const tick = el('div', 'ulm-tick');
    tick.style.left = `${elapsed * 100}%`;
    tick.title = `${Math.round(elapsed * 100)}% of the window has passed`;
    track.append(tick);
  }
  root.append(head, track);
  root.append(el('div', 'ulm-sub', win.resetsAt ? `Resets in ${formatDuration(win.resetsAt - now)} (${clock(win.resetsAt)})` : ''));
  root.append(el('div', `ulm-forecast pace-${fc?.pace || 'ok'}`, forecastText(fc, now)));
  if (win.key === 'seven_day') {
    const last = s.weeks?.[s.weeks.length - 1];
    const hits = (s.weeks || []).filter((w) => w.hit).length;
    const parts = [];
    if (last) parts.push(`Last week peaked at ${pct(last.peak)}${last.hit ? ' (limit hit)' : ''}`);
    if (s.weeks?.length > 1) parts.push(`${hits} of the last ${s.weeks.length} weeks hit the limit`);
    if (parts.length) root.append(el('div', 'ulm-sub', parts.join(' · ')));
  }
  return root;
}

function valueCard(s) {
  const root = el('div', 'ulm-card ulm-value');
  root.append(el('span', 'ulm-meter-label', 'Value this month'));
  const sp = s.spend;
  if (!sp) {
    root.append(el('div', 'ulm-sub', 'Adding up your sessions…'));
    return root;
  }
  root.append(el('div', 'ulm-value-big', money(sp.monthUsd)));
  const m = multiple(sp.monthUsd, s.planUsd);
  root.append(el('div', 'ulm-sub', `API-equivalent usage from Agent Wrangler sessions${m ? `: ${m} your ${money(s.planUsd)} plan` : ''}`));
  root.append(el('div', 'ulm-sub', `Last 30 days: ${money(sp.last30Usd)}${sp.estimatedUsd > 0 ? ` (${money(sp.estimatedUsd)} of it estimated)` : ''}`));
  return root;
}

function section(title, note, ...body) {
  const sec = el('section', 'ulm-section');
  sec.append(el('h3', null, title));
  if (note) sec.append(el('p', 'ulm-note', note));
  sec.append(...body);
  return sec;
}

function liveSection(s, api) {
  const list = el('div', 'ulm-rows');
  for (const r of s.live) {
    const row = el('div', 'ulm-row');
    const name = el('span', 'ulm-row-name');
    name.append(el('span', `ulm-dot ${r.working ? 'is-working' : ''}`), el('span', null, r.label));
    row.append(name, el('span', 'ulm-row-meta', `${r.task} · ${r.model}`), el('span', 'ulm-row-num', `${pct(r.ratePerHour)}/h`));
    const actions = el('span', 'ulm-row-actions');
    if (r.queued) actions.append(el('span', 'ulm-tag', 'Queued'));
    else actions.append(button('Pause until reset', 'ghost ulm-small', (b) => act(api, 'pause', { sessionId: r.sessionId }, b)));
    row.append(actions);
    list.append(row);
  }
  if (!s.live.length) list.append(el('p', 'ulm-empty', 'No Claude session is working right now.'));
  return list;
}

function queueSection(s, api) {
  const list = el('div', 'ulm-rows');
  for (const q of s.queue) {
    const row = el('div', 'ulm-row');
    row.append(
      el('span', 'ulm-row-name', q.label),
      el('span', 'ulm-row-meta', `${q.reason} · ${clock(q.at)}${q.onBoard ? '' : ' · no longer on the board'}`),
      el('span', 'ulm-row-num', ''),
    );
    const actions = el('span', 'ulm-row-actions');
    actions.append(
      button('Resume now', 'ghost ulm-small', (b) => act(api, 'resume', { sessionId: q.sessionId }, b)),
      button('Forget', 'ghost ulm-small', (b) => act(api, 'unqueue', { sessionId: q.sessionId }, b)),
    );
    row.append(actions);
    list.append(row);
  }
  return list;
}

function budgetEditor(task, budget, api, done) {
  const box = el('span', 'ulm-budget-edit');
  const input = el('input', 'ulm-budget-input');
  input.type = 'number';
  input.min = '1';
  input.max = '100';
  input.placeholder = '%';
  input.value = budget ? String(budget.budget) : '';
  input.setAttribute('aria-label', `Budget for ${task.name}, percent of a 5-hour window`);
  const select = el('select', 'ulm-budget-action');
  for (const [v, label] of [['warn', 'Warn'], ['pause', 'Pause']]) {
    const o = el('option', null, label);
    o.value = v;
    select.append(o);
  }
  select.value = budget?.action || 'warn';
  const save = button('Save', 'primary ulm-small', async (b) => {
    const res = await act(api, 'budget', { taskId: task.taskId, pct: input.value, action: select.value }, b);
    if (res?.ok) done();
  });
  const clear = button('Clear', 'ghost ulm-small', async (b) => {
    const res = await act(api, 'budget', { taskId: task.taskId, pct: '' }, b);
    if (res?.ok) done();
  });
  const cancel = button('Cancel', 'ghost ulm-small', done);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); if (e.key === 'Escape') done(); });
  box.append(input, select, save);
  if (budget) box.append(clear);
  box.append(cancel);
  setTimeout(() => input.focus(), 0);
  return box;
}

// Who used a window: one stacked bar on the same 0–100% scale as the meter,
// so the parts visibly add up to what's been used, then a table with one row
// per task (sessions on a line under it) and, for the 5-hour window, budgets.
const SEGMENTS = 6;
function breakdown(share, { limit, total, colors = new Map(), withSessions = false, budgets = null, api = null, ui = null }) {
  const wrap = el('div', 'ulm-breakdown');
  const budgetOf = new Map((budgets || []).map((b) => [b.taskId, b]));
  // Tasks with a budget but no use yet still get a row, so the budget shows.
  const tasks = [...share.tasks];
  if (budgets) for (const b of budgets) if (!tasks.some((t) => t.taskId === b.taskId)) tasks.push({ taskId: b.taskId, name: b.name, pct: 0, sessions: [] });
  const parts = tasks.filter((t) => t.pct > 0).map((t, i) => ({ ...t, cls: `c${(colors.get(t.taskId) ?? i) % SEGMENTS}` }));
  const others = [];
  if (share.outside > 0) others.push({ name: 'Outside Agent Wrangler', pct: share.outside, cls: 'is-other', note: 'Used while nothing on the board was spending: claude.ai, another machine and so on.' });
  if (share.untracked > 0) others.push({ name: 'Before tracking started', pct: share.untracked, cls: 'is-untracked', note: 'Used before the extension first saw this window.' });
  const used = total ?? [...parts, ...others].reduce((a, p) => a + p.pct, 0);

  const head = el('div', 'ulm-bd-head');
  head.append(el('strong', null, `${pct(used)} of the ${limit} used`), el('span', 'ulm-bd-sub', used > 0 ? ' so far. Who used it:' : ' so far.'));
  wrap.append(head);
  const bar = el('div', 'ulm-bd-bar');
  for (const p of [...parts, ...others]) {
    const seg = el('span', `ulm-bd-seg ${p.cls}`);
    seg.style.width = `${Math.min(100, p.pct)}%`;
    seg.title = `${p.name}: ${pct(p.pct)}`;
    bar.append(seg);
  }
  wrap.append(bar);
  const models = (share.models || []).filter((m) => m.pct > 0);
  const modelTotal = models.reduce((a, m) => a + m.pct, 0);
  if (models.length && modelTotal > 0) {
    wrap.append(el('div', 'ulm-bd-models', `By model: ${models.map((m) => `${m.name} ${Math.round((m.pct / modelTotal) * 100)}%`).join(' · ')} of what was used`));
  }
  if (share.estimatedUntracked > 0) {
    const when = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    wrap.append(el('div', 'ulm-bd-models', `≈ ${pct(share.estimatedUntracked)} of this is from before tracking started (${when(share.estimatedFrom)} – ${when(share.estimatedTo)}), split by what each session spent then according to Agent Wrangler's records. Figures marked ≈ include that estimate.`));
  }
  if (!parts.length && !others.length && !budgets?.length) return wrap;

  const table = el('div', `ulm-bd-table${budgets ? ' has-budgets' : ''}`);
  const th = el('div', 'ulm-bd-row is-header');
  th.append(el('span', null, 'Task'), el('span', 'ulm-bd-num', 'Used'));
  if (budgets) {
    const bh = el('span', 'ulm-bd-budget', 'Budget');
    bh.title = 'A task\'s share of one 5-hour window. Passing it warns you, or pauses the task\'s sessions until the reset.';
    th.append(bh);
  }
  table.append(th);
  const row = (p, budgetCell) => {
    const r = el('div', `ulm-bd-row ${p.cls || ''}`);
    const name = el('span', 'ulm-bd-name');
    name.append(el('span', `ulm-bd-swatch ${p.cls || 'is-none'}`), el('span', 'ulm-bd-label', p.name));
    if (p.note) name.title = p.note;
    const num = el('span', 'ulm-bd-num', `${p.estimated ? '≈' : ''}${pct(p.pct)}`);
    if (p.estimated) num.title = `${pct(p.estimated)} of this is estimated from before tracking started`;
    r.append(name, num);
    if (budgets) r.append(budgetCell || el('span'));
    return r;
  };
  for (const t of tasks) {
    const p = parts.find((x) => x.taskId === t.taskId) || { ...t, cls: '' };
    let cell = null;
    if (budgets) {
      const b = budgetOf.get(t.taskId);
      cell = el('span', 'ulm-bd-budget');
      if (ui.editing === t.taskId) {
        cell.append(budgetEditor(t, b, api, () => { ui.editing = null; ui.render(); }));
      } else if (b) {
        const meter = el('button', `ulm-bd-bmeter${b.over ? ' is-over' : ''}`);
        meter.type = 'button';
        meter.title = 'Change or remove this budget';
        const track = el('span', 'ulm-bd-btrack');
        const fill = el('span', 'ulm-bd-bfill');
        fill.style.width = `${Math.min(100, (t.pct / b.budget) * 100)}%`;
        track.append(fill);
        meter.append(track, el('span', 'ulm-bd-btext', `${b.over ? '⚠ ' : ''}${pct(t.pct)} of ${b.budget}% · ${b.action === 'pause' ? 'pauses' : 'warns'}`));
        meter.addEventListener('click', (e) => { e.stopPropagation(); ui.editing = t.taskId; ui.render(); });
        cell.append(meter);
      } else {
        cell.append(button('Set budget', 'ghost ulm-small ulm-budget-btn is-unset', () => { ui.editing = t.taskId; ui.render(); }));
      }
    }
    table.append(row(p, cell));
    if (withSessions && t.sessions.length > 1) {
      const line = el('div', 'ulm-bd-sessions');
      const shown = t.sessions.slice(0, 4).map((x) => `${x.label} ${x.estimated ? '≈' : ''}${pct(x.pct)}`);
      if (t.sessions.length > 4) shown.push(`${t.sessions.length - 4} more`);
      line.textContent = shown.join(' · ');
      table.append(line);
    } else if (withSessions && t.sessions.length === 1 && t.sessions[0].label !== t.name) {
      table.append(el('div', 'ulm-bd-sessions', `all from ${t.sessions[0].label}`));
    }
  }
  for (const o of others) table.append(row(o));
  wrap.append(table);
  return wrap;
}

function hungriest(s) {
  const list = el('div', 'ulm-rows');
  for (const r of s.weekTop) {
    const row = el('div', 'ulm-row');
    const outcome = el('span', 'ulm-row-actions');
    const p = r.produced;
    if (p && !p.shared && p.total > 0) {
      const parts = [`${p.total} PR${p.total === 1 ? '' : 's'}`];
      if (p.merged) parts.push(`${p.merged} merged`);
      if (p.open) parts.push(`${p.open} open`);
      const a = el('a', `ulm-tag ${p.merged ? 'pr-merged' : 'pr-open'}`, parts.join(' · '));
      a.href = p.latest.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = `Opened by this session${p.repos.length ? ` in ${p.repos.join(', ')}` : ''}. Latest: #${p.latest.number}${p.latest.title ? ` ${p.latest.title}` : ''}`;
      outcome.append(a);
    } else if (r.pr) {
      const a = el('a', `ulm-tag pr-${r.pr.state}`, `PR${r.pr.number ? ` #${r.pr.number}` : ''} ${r.pr.state}`);
      a.href = r.pr.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      if (r.pr.title) a.title = r.pr.title;
      outcome.append(a);
    } else {
      let label = 'archived';
      let title = 'No longer on the board';
      if (r.onBoard && p?.shared) { label = '–'; title = 'Shares its folder with another session, so its PRs can\'t be told apart'; }
      else if (r.onBoard && !p) { label = '…'; title = 'Reading its transcript'; }
      else if (r.onBoard) { label = 'no PRs'; title = 'It opened no pull requests'; }
      const tag = el('span', 'ulm-tag is-muted', label);
      tag.title = title;
      outcome.append(tag);
    }
    row.append(el('span', 'ulm-row-name', r.label), el('span', 'ulm-row-meta', r.task), el('span', 'ulm-row-num', pct(r.pct)), outcome);
    list.append(row);
  }
  if (!s.weekTop.length) list.append(el('p', 'ulm-empty', 'No attributed use yet this week.'));
  return list;
}

function historyStrip(history) {
  const wrap = el('div', 'ulm-history');
  if (!history.length) {
    wrap.append(el('p', 'ulm-empty', 'History builds up as 5-hour windows close.'));
    return wrap;
  }
  const strip = el('div', 'ulm-strip');
  for (const h of history) {
    const bar = el('div', `ulm-strip-bar${h.hit ? ' is-hit' : ''}`);
    bar.style.height = `${Math.max(3, Math.min(100, h.peak))}%`;
    const tasks = h.tasks.slice(0, 3).map((t) => `${t.name} ${pct(t.pct)}`).join(', ');
    bar.title = [
      `Window ending ${clock(h.resetsAt)}`,
      `Peak ${pct(h.peak)}${h.hit ? ' (limit hit)' : ''}`,
      tasks ? `Top: ${tasks}` : null,
      h.outside > 0 ? `Outside Agent Wrangler ${pct(h.outside)}` : null,
    ].filter(Boolean).join('\n');
    strip.append(bar);
  }
  wrap.append(strip);
  return wrap;
}

function historySummary(history, now) {
  const week = history.filter((h) => now - h.resetsAt <= 7 * 24 * 3_600_000);
  const hits = week.filter((h) => h.hit).length;
  const totals = new Map();
  for (const h of week) for (const t of h.tasks) totals.set(t.name, (totals.get(t.name) || 0) + t.pct);
  const top = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
  const parts = [`${hits} limit ${hits === 1 ? 'hit' : 'hits'} in the last 7 days`];
  if (top) parts.push(`most usage: ${top[0]}`);
  return parts.join(' · ');
}

// ---- The view ----------------------------------------------------------------

function render(root, api, ui) {
  // Don't redraw under an open budget editor: it would eat what's being typed.
  if (ui.editing && root.querySelector('.ulm-budget-edit')) return;
  const s = stateOf(api);
  const now = Date.now();
  const scroll = root.querySelector('.ulm-page')?.scrollTop || 0;
  root.replaceChildren();
  const page = el('div', 'ulm-page');

  const header = el('div', 'ulm-header');
  header.append(el('h2', null, 'Usage limits'));
  const status = el('span', 'ulm-status');
  if (s?.latest) {
    status.textContent = `Updated ${ago(s.latest.fetchedAt, now)}${s.latest.ok ? '' : ` · ⚠ ${s.latest.error}`}`;
    if (!s.latest.ok) status.classList.add('is-error');
  } else {
    status.textContent = 'Fetching your usage… the first figures arrive within a few seconds.';
  }
  if (s?.autoPausePercent) status.textContent += ` · auto-pause at ${s.autoPausePercent}%`;
  header.append(status, button('Refresh', 'ghost ulm-refresh', async (b) => {
    b.textContent = 'Refreshing…';
    await act(api, 'refresh', {}, b);
    b.textContent = 'Refresh';
  }));
  page.append(header);

  if (!s?.latest?.windows?.length) {
    root.append(page);
    return;
  }

  const cards = el('div', 'ulm-meters');
  for (const key of ['five_hour', 'seven_day']) {
    const win = windowOf(s, key);
    if (win) cards.append(meter(win, s.forecast?.[key], s, now));
  }
  cards.append(valueCard(s));
  page.append(cards);

  if (s.forecast?.five_hour) {
    page.append(section('This 5-hour window', null, windowChart({ series: s.series || [], forecast: s.forecast.five_hour, warn: s.warnPercent, now })));
  }
  if (s.forecast?.seven_day) {
    page.append(section('This week', 'The weekly limit since it last reset, with the projection to its reset.', windowChart({ series: s.weekSeries || [], forecast: s.forecast.seven_day, warn: s.warnPercent, now })));
  }

  page.append(section('Live now', 'Sessions using the limit right now, and how fast (share of the 5-hour limit per hour, over the last 15 minutes).', liveSection(s, api)));
  if (s.queue?.length) page.append(section('Paused until the reset', 'These are woken with a message when the window resets.', queueSection(s, api)));

  // One colour per task in both sections: tasks in order of first appearance.
  const colors = new Map();
  for (const t of [...s.thisWindow.tasks, ...s.thisWeek.tasks]) if (!colors.has(t.taskId)) colors.set(t.taskId, colors.size);
  const fivePct = s.latest?.windows?.find((w) => w.key === 'five_hour')?.percent;
  const weekPct = s.latest?.windows?.find((w) => w.key === 'seven_day')?.percent;
  page.append(section(
    'Who used this window',
    'Estimated by splitting each rise in the limit between the sessions spending at the time.',
    breakdown(s.thisWindow, { limit: '5-hour limit', total: fivePct, colors, withSessions: true, budgets: s.budgets || [], api, ui }),
  ));
  page.append(section('Who used this week', null, breakdown(s.thisWeek, { limit: 'weekly limit', total: weekPct, colors, withSessions: true })));
  page.append(section('Hungriest sessions this week', 'And the pull requests each one opened.', hungriest(s)));
  const ww = s.weekWindows || [];
  page.append(section(
    'Your week in 5-hour windows',
    weekSummary(ww, now),
    weekTimeline(ww, { now, warn: s.warnPercent }),
    taskTotalsList(ww),
  ));
  page.append(section('When you use Claude', 'Rises in the 5-hour limit by weekday and hour, over the last 4 weeks, in your local time.', heatmap(s.hourly || [])));
  page.append(section('History', historySummary(s.history, now), historyStrip(s.history)));
  root.append(page);
  page.scrollTop = scroll;
}

function createView(api) {
  let root = null;
  let unsub = null;
  let timer = null;
  const ui = { editing: null, render: () => {} };
  return {
    id: VIEW_ID,
    label: 'Usage',
    icon: ICON,
    mount(host, mountApi) {
      root = host;
      const a = mountApi || api;
      ui.render = () => { if (root) render(root, a, ui); };
      ui.render();
      unsub = a.onState?.(() => ui.render()) || null;
      // Countdowns move between state changes.
      timer = setInterval(() => ui.render(), 30_000);
    },
    update() {
      ui.render();
    },
    // A number on the rail button once either limit passes the warning level.
    badge() {
      const s = stateOf(api);
      if (!s?.latest?.windows) return 0;
      const top = Math.max(0, ...s.latest.windows.map((w) => w.percent));
      return top >= (s.warnPercent || 75) ? Math.round(top) : 0;
    },
    unmount() {
      unsub?.();
      clearInterval(timer);
      unsub = null;
      timer = null;
      root = null;
      ui.render = () => {};
    },
  };
}

function createPill(api) {
  return {
    id: 'share',
    label: 'Usage share',
    mount(host) {
      const tag = el('span', 'card-tag ulm-pill');
      tag.hidden = true;
      host.append(tag);
    },
    update(host, session) {
      const tag = host.querySelector('.ulm-pill');
      if (!tag) return;
      const s = stateOf(api);
      const share = s?.cardShare?.[session?.sessionId];
      const queued = s?.queue?.some((q) => q.sessionId === session?.sessionId);
      if (!queued && !(share >= PILL_MIN_PCT)) { tag.hidden = true; return; }
      tag.hidden = false;
      const text = queued ? `⏸ until reset${share >= PILL_MIN_PCT ? ` · 5h ${pct(share)}` : ''}` : `5h ${pct(share)}`;
      if (tag.textContent !== text) tag.textContent = text;
      tag.classList.toggle('is-queued', Boolean(queued));
      tag.title = [
        share >= PILL_MIN_PCT ? `Used about ${pct(share)} of your 5-hour limit this window (estimated)` : null,
        queued ? 'Paused by Usage Limit Manager; it will be woken after the reset' : null,
      ].filter(Boolean).join('\n');
    },
  };
}

// Alerts run whether or not the view is open.
function startAlerts(api) {
  const load = () => {
    try { return { ...emptyMemory(), ...JSON.parse(localStorage.getItem(MEMORY_KEY) || '{}') }; } catch { return emptyMemory(); }
  };
  const check = () => {
    const s = stateOf(api);
    if (!s) return;
    const memory = load();
    const first = memory.lastFive == null && memory.keys.length === 0;
    const alerts = decideAlerts(s, memory);
    try { localStorage.setItem(MEMORY_KEY, JSON.stringify(memory)); } catch { /* private mode */ }
    // The very first check only learns what's already true, so installing the
    // extension at 80% doesn't greet you with a pile of alerts.
    if (first) return;
    const open = () => { if (globalThis.location) globalThis.location.hash = `#view=ext:usage-limit-manager:${VIEW_ID}`; };
    for (const a of alerts) {
      if (a.persistent && api.ui?.notify) {
        api.ui.notify({ id: a.id, title: a.text, body: a.detail, actions: [{ id: 'open', label: 'Open Usage', primary: true }] })
          .then((choice) => { if (choice === 'open') open(); })
          .catch(() => {});
      } else {
        api.ui?.toast?.({ severity: a.severity, text: a.text, detail: a.detail, actions: [{ label: 'Open Usage', onClick: open }] });
      }
    }
  };
  api.onState?.(check);
  check();
}

export default {
  register(slots) {
    const api = slots.api;
    slots.register('view', createView(api));
    slots.register('card.pill', createPill(api));
    startAlerts(api);
  },
};

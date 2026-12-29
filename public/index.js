// The board half: a Usage view in the rail (meters, forecast, who used the
// window, history) with a badge once a limit passes the warning level, and a
// pill on each Claude card showing its estimated share of the 5-hour window.
// Everything reads this extension's own state (api.state()), which the deck half
// publishes on every rebuild. Every string goes in through textContent.
import { formatDuration, toneFor, elapsedFraction, forecastText, ago, pct, clock } from './format.js';

const STATE_KEY = 'usageLimitManager';
const VIEW_ID = 'usage';
const PILL_MIN_PCT = 0.5;

const ICON = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function stateOf(api) {
  return api?.state?.()?.[STATE_KEY] || null;
}

function windowOf(s, key) {
  return s?.latest?.windows?.find((w) => w.key === key) || null;
}

function meter(win, fc, warn, now) {
  const root = el('div', `ulm-meter tone-${toneFor(win.percent, warn)}`);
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
  const sub = el('div', 'ulm-meter-sub');
  sub.textContent = win.resetsAt ? `Resets in ${formatDuration(win.resetsAt - now)} (${clock(win.resetsAt)})` : '';
  const fcLine = el('div', `ulm-forecast pace-${fc?.pace || 'ok'}`, forecastText(fc, now));
  root.append(head, track, sub, fcLine);
  return root;
}

function shareRows(share, { withSessions }) {
  const list = el('div', 'ulm-shares');
  const max = Math.max(1, ...share.tasks.map((t) => t.pct), share.outside, share.untracked);
  const row = (name, value, cls = '') => {
    const r = el('div', `ulm-share ${cls}`);
    const bar = el('div', 'ulm-share-bar');
    const fill = el('div', 'ulm-share-fill');
    fill.style.width = `${(value / max) * 100}%`;
    bar.append(fill);
    r.append(el('span', 'ulm-share-name', name), bar, el('span', 'ulm-share-pct', pct(value)));
    return r;
  };
  for (const t of share.tasks) {
    list.append(row(t.name, t.pct, 'is-task'));
    if (withSessions) for (const s of t.sessions.slice(0, 5)) list.append(row(s.label, s.pct, 'is-session'));
  }
  if (share.outside > 0) list.append(row('Outside Agent Wrangler', share.outside, 'is-other'));
  if (share.untracked > 0) list.append(row('Before tracking started', share.untracked, 'is-other'));
  if (!list.childElementCount) list.append(el('p', 'ulm-empty', 'Nothing used yet in this window.'));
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

function render(root, api) {
  const s = stateOf(api);
  const now = Date.now();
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
  const refresh = el('button', 'ghost ulm-refresh', 'Refresh');
  refresh.type = 'button';
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    refresh.textContent = 'Refreshing…';
    await api.act('usage-limit-manager-refresh', {});
    refresh.disabled = false;
    refresh.textContent = 'Refresh';
  });
  header.append(status, refresh);
  page.append(header);

  if (!s?.latest?.windows?.length) {
    root.append(page);
    return;
  }

  const meters = el('div', 'ulm-meters');
  for (const key of ['five_hour', 'seven_day']) {
    const win = windowOf(s, key);
    if (win) meters.append(meter(win, s.forecast?.[key], s.warnPercent, now));
  }
  page.append(meters);

  const section = (title, body, note) => {
    const sec = el('section', 'ulm-section');
    sec.append(el('h3', null, title));
    if (note) sec.append(el('p', 'ulm-note', note));
    sec.append(body);
    return sec;
  };
  page.append(section('This 5-hour window', shareRows(s.thisWindow, { withSessions: true }), 'Share of the limit each task and session used, estimated from what each was spending.'));
  page.append(section('This week', shareRows(s.thisWeek, { withSessions: false })));
  page.append(section('History', historyStrip(s.history), historySummary(s.history, now)));
  root.append(page);
}

function createView(api) {
  let root = null;
  let unsub = null;
  let timer = null;
  return {
    id: VIEW_ID,
    label: 'Usage',
    icon: ICON,
    mount(host, mountApi) {
      root = host;
      const a = mountApi || api;
      render(root, a);
      unsub = a.onState?.(() => render(root, a)) || null;
      // Countdowns move between state changes.
      timer = setInterval(() => render(root, a), 30_000);
    },
    update() {
      if (root) render(root, api);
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
      const share = stateOf(api)?.cardShare?.[session?.sessionId];
      if (!(share >= PILL_MIN_PCT)) { tag.hidden = true; return; }
      tag.hidden = false;
      const text = `5h ${pct(share)}`;
      if (tag.textContent !== text) tag.textContent = text;
      tag.title = `Used about ${pct(share)} of your 5-hour limit this window (estimated)`;
    },
  };
}

export default {
  register(slots) {
    const api = slots.api;
    slots.register('view', createView(api));
    slots.register('card.pill', createPill(api));
  },
};

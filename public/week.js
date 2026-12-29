// "Your week in 5-hour windows": one row per day for the last 7 days, each
// real window drawn where it ran, filled to its peak; plus a summary line and
// each task's use measured in whole 5-hour limits.
import { pct, toneFor } from './format.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function localMidnight(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dayName = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short' });

export function windowTitle(w) {
  const tasks = w.tasks.filter((t) => t.pct > 0).slice(0, 4).map((t) => `${t.name} ${pct(t.pct)}`);
  return [
    `${dayName(w.start)} ${time(w.start)}–${time(w.end)}${w.open ? ' (now)' : ''}`,
    `Peak ${pct(w.peak)}${w.hit ? ' (limit hit)' : ''}`,
    tasks.length ? `Used by: ${tasks.join(', ')}` : null,
    w.outside > 0 ? `Outside Agent Wrangler ${pct(w.outside)}` : null,
    w.untracked > 0 ? `Before tracking started ${pct(w.untracked)}` : null,
  ].filter(Boolean).join('\n');
}

export function weekTimeline(windows, { now = Date.now(), warn = 75 } = {}) {
  const root = el('div', 'ulm-week');
  const today = localMidnight(now);
  // The hour scale.
  const scale = el('div', 'ulm-week-row ulm-week-scale');
  scale.append(el('span', 'ulm-week-day'));
  const ticks = el('div', 'ulm-week-track');
  for (let h = 0; h <= 24; h += 3) {
    const t = el('span', 'ulm-week-tick', h < 24 ? String(h).padStart(2, '0') : '');
    t.style.left = `${(h / 24) * 100}%`;
    ticks.append(t);
  }
  scale.append(ticks);
  root.append(scale);

  for (let i = 6; i >= 0; i -= 1) {
    const dayStart = today - i * DAY;
    // DST days are 23 or 25 hours; measure each day itself.
    const dayEnd = localMidnight(dayStart + DAY + 2 * HOUR);
    const row = el('div', 'ulm-week-row');
    row.append(el('span', 'ulm-week-day', i === 0 ? 'Today' : dayName(dayStart)));
    const track = el('div', 'ulm-week-track');
    if (i === 0) {
      const nowMark = el('span', 'ulm-week-now');
      nowMark.style.left = `${((now - dayStart) / (dayEnd - dayStart)) * 100}%`;
      track.append(nowMark);
    }
    for (const w of windows) {
      const a = Math.max(w.start, dayStart);
      const b = Math.min(w.end, dayEnd);
      if (b <= a) continue;
      const tone = w.hit ? 'hit' : toneFor(w.peak, warn);
      const block = el('div', `ulm-week-win tone-${tone}${w.open ? ' is-open' : ''}`);
      block.style.left = `${((a - dayStart) / (dayEnd - dayStart)) * 100}%`;
      block.style.width = `${((b - a) / (dayEnd - dayStart)) * 100}%`;
      const fill = el('div', 'ulm-week-fill');
      fill.style.height = `${Math.max(4, Math.min(100, w.peak))}%`;
      block.append(fill);
      // Label the piece that holds the window's start, when there's room.
      if (a === w.start && b - a >= 2 * HOUR) block.append(el('span', 'ulm-week-label', pct(w.peak)));
      block.title = windowTitle(w);
      track.append(block);
    }
    row.append(track);
    root.append(row);
  }
  return root;
}

export function weekSummary(windows, now = Date.now()) {
  if (!windows.length) return 'No 5-hour windows recorded in the last 7 days yet.';
  const closed = windows.filter((w) => !w.open);
  const hits = windows.filter((w) => w.hit).length;
  const avg = closed.length ? closed.reduce((a, w) => a + w.peak, 0) / closed.length : null;
  const byDay = new Map();
  for (const w of windows) {
    const d = localMidnight(w.start);
    byDay.set(d, (byDay.get(d) || 0) + w.peak);
  }
  const busiest = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0];
  const parts = [`${windows.length} window${windows.length === 1 ? '' : 's'}`, `${hits} hit the limit`];
  if (avg != null) parts.push(`average peak ${pct(avg)}`);
  if (busiest && byDay.size > 1) parts.push(`busiest day ${localMidnight(now) === busiest[0] ? 'today' : dayName(busiest[0])}`);
  return parts.join(' · ');
}

// Each task's use over the week in whole 5-hour limits: 140% is "1.4 limits".
export function taskTotals(windows) {
  const totals = new Map();
  const add = (name, v, cls) => {
    if (!(v > 0)) return;
    const t = totals.get(name) || { name, pct: 0, windows: 0, cls };
    t.pct += v;
    t.windows += 1;
    totals.set(name, t);
  };
  for (const w of windows) {
    for (const t of w.tasks) add(t.name, t.pct, 'is-task');
    add('Outside Agent Wrangler', w.outside, 'is-other');
    add('Before tracking started', w.untracked, 'is-other');
  }
  return [...totals.values()].sort((a, b) => (a.cls === b.cls ? b.pct - a.pct : a.cls === 'is-task' ? -1 : 1));
}

export function limitsWorth(p) {
  const n = p / 100;
  if (n < 0.1) return `${pct(p)} of a limit`;
  return n.toFixed(1) === '1.0' ? "1.0 limit's worth" : `${n.toFixed(1)} limits' worth`;
}

export function taskTotalsList(windows) {
  const list = el('div', 'ulm-rows ulm-week-totals');
  for (const t of taskTotals(windows)) {
    const row = el('div', `ulm-row ${t.cls}`);
    row.append(
      el('span', 'ulm-row-name', t.name),
      el('span', 'ulm-row-meta', `across ${t.windows} window${t.windows === 1 ? '' : 's'}`),
      el('span', 'ulm-row-num', limitsWorth(t.pct)),
      el('span'),
    );
    list.append(row);
  }
  return list;
}

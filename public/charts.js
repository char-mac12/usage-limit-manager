// SVG and grid charts for the Usage view. Built with DOM calls only (the board's
// CSP forbids inline script, and every string goes in as text).
import { clock, pct } from './format.js';

const SVG = 'http://www.w3.org/2000/svg';
const HOUR = 3_600_000;

function svg(tag, attrs = {}) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

// The current 5-hour window: used % over time, a dotted projection to the
// reset, the warning and 100% lines, and a "now" marker.
export function windowChart({ series, forecast, warn, now }) {
  const W = 600;
  const H = 150;
  const PAD = { l: 34, r: 22, t: 10, b: 22 };
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'ulm-chart', role: 'img' });
  if (!forecast?.resetsAt) return root;
  const end = forecast.resetsAt;
  const start = end - (forecast.windowMs || 5 * HOUR);
  const yMax = Math.max(100, forecast.projectedAtReset || 0, ...series.map((p) => p.pct)) > 100 ? 120 : 100;
  const x = (t) => PAD.l + ((Math.min(end, Math.max(start, t)) - start) / (end - start)) * (W - PAD.l - PAD.r);
  const y = (v) => PAD.t + (1 - Math.min(yMax, Math.max(0, v)) / yMax) * (H - PAD.t - PAD.b);
  root.setAttribute('aria-label', `${forecast.key === 'seven_day' ? 'Weekly' : '5-hour'} window: ${pct(forecast.percent)} used, projected ${pct(forecast.projectedAtReset)} at reset`);

  for (const v of [0, 50, 100]) {
    root.append(svg('line', { x1: PAD.l, x2: W - PAD.r, y1: y(v), y2: y(v), class: v === 100 ? 'ulm-c-limit' : 'ulm-c-grid' }));
    const label = svg('text', { x: PAD.l - 6, y: y(v) + 4, class: 'ulm-c-axis', 'text-anchor': 'end' });
    label.textContent = `${v}%`;
    root.append(label);
  }
  if (warn && warn < 100) root.append(svg('line', { x1: PAD.l, x2: W - PAD.r, y1: y(warn), y2: y(warn), class: 'ulm-c-warn' }));
  if (end - start > 2 * 24 * HOUR) {
    // A week: a tick and weekday at each local midnight.
    const d = new Date(start);
    d.setHours(24, 0, 0, 0);
    for (let t = d.getTime(); t < end; t = new Date(new Date(t).setHours(24, 0, 0, 0)).getTime()) {
      root.append(svg('line', { x1: x(t), x2: x(t), y1: PAD.t, y2: H - PAD.b, class: 'ulm-c-grid' }));
      const label = svg('text', { x: x(t + 12 * HOUR), y: H - 6, class: 'ulm-c-axis', 'text-anchor': 'middle' });
      label.textContent = new Date(t).toLocaleDateString([], { weekday: 'short' });
      if (t + 12 * HOUR < end) root.append(label);
    }
  } else {
    for (let t = Math.ceil(start / HOUR) * HOUR; t <= end; t += HOUR) {
      const label = svg('text', { x: x(t), y: H - 6, class: 'ulm-c-axis', 'text-anchor': 'middle' });
      label.textContent = new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      root.append(label);
    }
  }

  const pts = series.filter((p) => p.t >= start && p.t <= end);
  // Before tracking started there are no points: join the window's start to
  // the first one with a faint line, rather than leave a gap.
  if (pts.length && pts[0].t - start > 30 * 60_000 && pts[0].pct > 0) {
    const gap = svg('line', { x1: x(start), y1: y(0), x2: x(pts[0].t), y2: y(pts[0].pct), class: 'ulm-c-gap' });
    const tip = svg('title');
    tip.textContent = 'Before tracking started';
    gap.append(tip);
    root.append(gap);
  }
  if (pts.length) {
    const area = `M${x(pts[0].t)},${y(0)} ${pts.map((p) => `L${x(p.t)},${y(p.pct)}`).join(' ')} L${x(pts[pts.length - 1].t)},${y(0)} Z`;
    root.append(svg('path', { d: area, class: 'ulm-c-area' }));
    root.append(svg('polyline', { points: pts.map((p) => `${x(p.t)},${y(p.pct)}`).join(' '), class: 'ulm-c-line' }));
  }
  // Projection from now to the reset (or to where it hits 100%).
  const nowT = Math.min(end, now);
  const projEnd = forecast.hitsAt && forecast.hitsAt < end ? forecast.hitsAt : end;
  const projVal = forecast.hitsAt && forecast.hitsAt < end ? 100 : forecast.projectedAtReset;
  if (!forecast.early && forecast.percent < 100 && projEnd > nowT) {
    root.append(svg('line', { x1: x(nowT), y1: y(forecast.percent), x2: x(projEnd), y2: y(projVal), class: `ulm-c-proj pace-${forecast.pace}` }));
  }
  root.append(svg('line', { x1: x(nowT), x2: x(nowT), y1: PAD.t, y2: H - PAD.b, class: 'ulm-c-now' }));
  const dot = svg('circle', { cx: x(nowT), cy: y(forecast.percent), r: 3.5, class: 'ulm-c-dot' });
  const tip = svg('title');
  tip.textContent = `Now: ${pct(forecast.percent)} · resets ${clock(end)}`;
  dot.append(tip);
  root.append(dot);
  return root;
}

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// Usage by weekday and hour, in local time, over the stored hours (up to 4 weeks).
export function heatmap(hourly) {
  const grid = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const { t, pct: v } of hourly) {
    const d = new Date(t);
    grid[(d.getDay() + 6) % 7][d.getHours()] += v;
  }
  const max = Math.max(0, ...grid.flat());
  const root = document.createElement('div');
  root.className = 'ulm-heat';
  const corner = document.createElement('span');
  root.append(corner);
  for (let h = 0; h < 24; h += 1) {
    const s = document.createElement('span');
    s.className = 'ulm-heat-hour';
    s.textContent = h % 3 === 0 ? String(h).padStart(2, '0') : '';
    root.append(s);
  }
  grid.forEach((row, di) => {
    const label = document.createElement('span');
    label.className = 'ulm-heat-day';
    label.textContent = DAYS[di];
    root.append(label);
    row.forEach((v, h) => {
      const cell = document.createElement('span');
      cell.className = 'ulm-heat-cell';
      cell.style.setProperty('--a', max > 0 ? String(0.08 + 0.92 * (v / max)) : '0.04');
      if (v <= 0) cell.classList.add('is-zero');
      cell.title = `${DAYS[di]} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00 · ${pct(v)} of the 5-hour limit used (all weeks)`;
      root.append(cell);
    });
  });
  return root;
}

// One stacked bar of the window's use by model.
export function modelBar(models) {
  const total = models.reduce((a, m) => a + m.pct, 0);
  const wrap = document.createElement('div');
  wrap.className = 'ulm-models';
  if (!(total > 0)) return wrap;
  const bar = document.createElement('div');
  bar.className = 'ulm-models-bar';
  const legend = document.createElement('div');
  legend.className = 'ulm-models-legend';
  models.forEach((m, i) => {
    const seg = document.createElement('span');
    seg.className = `ulm-model-seg m${i % 4}`;
    seg.style.width = `${(m.pct / total) * 100}%`;
    seg.title = `${m.name}: ${pct(m.pct)} of the limit (${Math.round((m.pct / total) * 100)}% of attributed use)`;
    bar.append(seg);
    const key = document.createElement('span');
    key.className = `ulm-model-key m${i % 4}`;
    key.textContent = `${m.name} ${Math.round((m.pct / total) * 100)}%`;
    legend.append(key);
  });
  wrap.append(bar, legend);
  return wrap;
}

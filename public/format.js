// Pure text helpers for the board half, kept apart so they can be tested in node.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// "3h 28m", "2d 4h", "12m", "<1m".
export function formatDuration(ms) {
  if (!(ms > 0)) return 'now';
  if (ms < MINUTE) return '<1m';
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  const m = Math.floor((ms % HOUR) / MINUTE);
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

export function toneFor(percent, warn = 75) {
  if (percent >= 90) return 'danger';
  if (percent >= warn) return 'warn';
  return 'ok';
}

// How far through its window we are, 0–1, or null without a reset time.
export function elapsedFraction(windowMs, resetsAt, now) {
  if (!resetsAt || !windowMs) return null;
  return Math.min(1, Math.max(0, 1 - (resetsAt - now) / windowMs));
}

const clockFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
export const clock = (ms) => clockFmt.format(new Date(ms));

// One line on where a window is heading.
export function forecastText(fc, now) {
  if (!fc) return '';
  if (fc.percent >= 100) return `Limit reached. Resets in ${formatDuration(fc.resetsAt - now)}.`;
  if (fc.early) return `Early in the window: ${Math.round(fc.percent)}% so far. A forecast follows once there's more to go on.`;
  if (fc.hitsAt != null) {
    const early = fc.resetsAt - fc.hitsAt;
    return `At this pace you run out around ${clock(fc.hitsAt)}, ${formatDuration(early)} before it resets.`;
  }
  if (fc.ratePerHour <= 0) return 'Not moving right now.';
  return `At this pace: about ${Math.round(fc.projectedAtReset)}% by reset.`;
}

export function ago(ms, now) {
  if (ms == null) return 'never';
  const d = now - ms;
  return d < MINUTE ? 'just now' : `${formatDuration(d)} ago`;
}

export function money(n) {
  if (n == null || !Number.isFinite(n)) return '–';
  return n >= 100 ? `$${Math.round(n).toLocaleString()}` : `$${n.toFixed(2)}`;
}

// "7×" or "0.4×": API-equivalent spend against the plan price.
export function multiple(spend, plan) {
  if (!(spend > 0) || !(plan > 0)) return null;
  const m = spend / plan;
  return m >= 10 ? `${Math.round(m)}×` : `${m.toFixed(1)}×`;
}

export function pct(n) {
  if (n == null) return '–';
  return n > 0 && n < 1 ? '<1%' : `${Math.round(n)}%`;
}

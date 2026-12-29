// Which alerts a new state should raise. Pure: `memory` (kept in localStorage by
// the caller) records what this browser has already shown, so a reload or a
// second tab doesn't repeat them.
import { pct, formatDuration } from './format.js';

const KEEP = 200;

export function emptyMemory() {
  return { keys: [], lastFive: null };
}

function once(memory, key) {
  if (memory.keys.includes(key)) return false;
  memory.keys.push(key);
  if (memory.keys.length > KEEP) memory.keys.splice(0, memory.keys.length - KEEP);
  return true;
}

export function decideAlerts(s, memory, now = Date.now()) {
  const out = [];
  const windows = s?.latest?.ok ? s.latest.windows || [] : [];
  const warn = s?.warnPercent || 75;
  for (const w of windows) {
    const level = w.percent >= 90 ? 'danger' : w.percent >= warn ? 'warn' : null;
    if (!level) continue;
    // A danger alert stands in for a warn one: mark both as seen.
    if (level === 'danger') {
      once(memory, `${w.key}:${w.resetsAt}:warn`);
      if (once(memory, `${w.key}:${w.resetsAt}:danger`)) {
        out.push({ id: `limit-${w.key}`, severity: 'error', persistent: true, text: `${w.label} limit at ${pct(w.percent)}`, detail: `Resets in ${formatDuration(w.resetsAt - now)}. Consider pausing sessions or switching to a lighter model.` });
      }
    } else if (once(memory, `${w.key}:${w.resetsAt}:warn`)) {
      out.push({ id: `limit-${w.key}`, severity: 'warning', text: `${w.label} limit at ${pct(w.percent)}`, detail: `Resets in ${formatDuration(w.resetsAt - now)}.` });
    }
  }

  const five = windows.find((w) => w.key === 'five_hour');
  if (five) {
    const prev = memory.lastFive;
    if (prev && prev.resetsAt !== five.resetsAt && Math.abs(prev.resetsAt - five.resetsAt) > 120_000 && prev.percent >= warn) {
      if (once(memory, `reset:${five.resetsAt}`)) {
        const queued = (s.queue || []).length;
        out.push({ id: 'reset', severity: 'success', text: 'Your 5-hour window has reset', detail: queued ? `${queued} paused session(s) are being woken.` : `Back to ${pct(five.percent)}.` });
      }
    }
    memory.lastFive = { resetsAt: five.resetsAt, percent: five.percent };
  }

  for (const b of s?.budgets || []) {
    if (!b.over || !five) continue;
    if (once(memory, `budget:${b.taskId}:${five.resetsAt}`)) {
      out.push({ id: `budget-${b.taskId}`, severity: 'warning', text: `${b.name} passed its ${b.budget}% budget`, detail: b.action === 'pause' ? 'Its working sessions are paused until the reset.' : `It has used ${pct(b.used)} of this 5-hour window.` });
    }
  }

  for (const q of s?.queue || []) {
    if (q.reason === 'paused by you') continue;
    if (once(memory, `paused:${q.sessionId}:${q.at}`)) {
      out.push({ id: `paused-${q.sessionId}`, severity: 'info', text: `Paused ${q.label}`, detail: `Reason: ${q.reason}. It will be woken after the reset.` });
    }
  }
  return out;
}

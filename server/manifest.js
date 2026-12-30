import { fileURLToPath } from 'node:url';
import { fetchUsage } from './usage-api.js';
import { UsageStore } from './store.js';
import {
  boardSnapshot, recordFetch, view, headroom, setBudget, enqueue, pausesDue, resumesDue, trackedSince, taskName,
} from './tracker.js';
import { spendSummary } from './value.js';
import { backfillUntracked } from './backfill.js';
import { createProducedScanner, summarizeProduced } from './produced.js';

// The extension manifest (agent-wrangler docs/extensions.md). `dir` is the repo
// root so the board half's files resolve inside `<dir>/public/`; for an installed
// copy discovery overwrites it with the real location.
export const dir = fileURLToPath(new URL('..', import.meta.url));

export const ID = 'usage-limit-manager';
export const VERSION = '0.2.6';
export const STATE_KEY = 'usageLimitManager';
export const DEFAULT_POLL_MINUTES = 2;
export const DEFAULT_WARN_PERCENT = 75;
export const DEFAULT_PLAN_USD = 20;
const MAX_BACKOFF_MS = 30 * 60_000;

export const RESUME_TEXT = 'Your Claude usage window has reset (Usage Limit Manager paused you until now). Carry on with what you were doing.';

export function pollMs(setting) {
  const n = Number(setting);
  return Number.isFinite(n) && n >= 1 ? n * 60_000 : DEFAULT_POLL_MINUTES * 60_000;
}

export function warnPercent(setting) {
  const n = Number(setting);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? n : DEFAULT_WARN_PERCENT;
}

// Empty means off.
export function autoPausePercent(setting) {
  if (setting == null || setting === '') return null;
  const n = Number(setting);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? n : null;
}

export function planUsd(setting) {
  const n = Number(setting);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_PLAN_USD;
}

// Interrupt a card if it's working, and queue it to be woken after the reset.
export async function pauseCard(host, state, board, sessionId, reason, now = Date.now()) {
  const card = board.cards[sessionId];
  if (!card) return { ok: false, error: 'That session is not on the board.' };
  const queued = enqueue(state, sessionId, card, now, reason);
  if (!queued) return { ok: true, already: true };
  let interrupted = false;
  if (card.status === 'working') interrupted = Boolean(await host.sessions.interrupt(sessionId));
  host.log(`paused ${sessionId} (${reason})${interrupted ? '' : ': it was not working, so it was only queued'}`);
  return { ok: true, interrupted };
}

// Wake every queued card after a reset. One that's already working was picked
// back up by someone else, so it is only dequeued.
export async function resumeQueued(host, state, board, ids = resumesDue(state)) {
  const woke = [];
  for (const id of ids) {
    const card = board.cards[id];
    delete state.queue[id];
    if (!card || card.status === 'working') continue;
    const res = await host.deliver(id, RESUME_TEXT);
    if (res && res.error) host.log(`couldn't wake ${id}: ${res.error}`);
    else woke.push(id);
  }
  if (woke.length) host.log(`woke ${woke.length} paused session(s) after the reset`);
  return woke;
}

// Fetch scheduling: one request in flight, the poll interval between successes,
// exponential backoff after failures (honouring a 429's Retry-After). After
// each fetch it applies budgets and the auto-pause level, and wakes queued
// sessions on a reset.
export function createPoller({ fetcher = fetchUsage, clock = () => Date.now() } = {}) {
  let graph = null;
  let lastAttempt = 0;
  let failures = 0;
  let notBefore = 0;
  let inflight = null;
  let spend = null;

  async function refreshSpend(host) {
    try {
      const rows = await host.usage.byCard();
      spendRows = rows;
      spend = spendSummary(rows, new Date(clock()));
    } catch (err) {
      host.log(`spend scan failed: ${err.message}`);
    }
  }

  async function poll(host) {
    if (inflight) return inflight;
    const now = clock();
    lastAttempt = now;
    inflight = (async () => {
      const res = await fetcher({ now });
      const store = host.stores.usage;
      const state = store.state;
      if (res.ok) {
        failures = 0;
        notBefore = 0;
      } else {
        failures += 1;
        const backoff = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (failures - 1));
        notBefore = now + Math.max(backoff, res.retryAfterMs || 0);
        if (failures === 1) host.log(`usage fetch failed: ${res.error}`);
      }
      const board = boardSnapshot(graph);
      const { fiveHourReset, weekReset } = recordFetch(state, res, board, now);
      if (res.ok) {
        if (fiveHourReset || weekReset) await resumeQueued(host, state, board);
        for (const p of pausesDue(state, board, { autoPausePercent: autoPausePercent(host.settings.get('autoPausePercent')) })) {
          await pauseCard(host, state, board, p.sessionId, p.reason, now);
        }
      }
      store.save();
      await refreshSpend(host);
      return state.latest;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    poll,
    noteGraph(g) { if (g) graph = g; },
    get graph() { return graph; },
    get spend() { return spend; },
    tick(host) {
      const now = clock();
      if (now < notBefore) return null;
      // Wait for the first board graph, so the first sample has spend to compare.
      if (!graph) return null;
      const latest = host.stores.usage.state.latest;
      if (latest && now - lastAttempt < pollMs(host.settings.get('pollMinutes'))) return null;
      return poll(host);
    },
  };
}

// The latest host.usage.byCard() rows, for estimating pre-tracking use.
let spendRows = null;
const poller = createPoller();

// What the week's hungriest sessions produced, read from their transcripts
// after each poll. A folder shared by several Claude cards can't be split
// between them, so those are marked `shared` instead.
const scanner = createProducedScanner();
const produced = new Map();
let scanning = false;
async function refreshProduced(host) {
  if (scanning || !poller.graph) return;
  scanning = true;
  try {
    const board = boardSnapshot(poller.graph);
    const v = view(host.stores.usage.state, board, Date.now());
    const byCwd = new Map();
    for (const c of Object.values(board.cards)) if (c.cwd) byCwd.set(c.cwd, (byCwd.get(c.cwd) || 0) + 1);
    for (const row of v.weekTop) {
      const cwd = board.cards[row.sessionId]?.cwd;
      if (!cwd) continue;
      if (byCwd.get(cwd) > 1) { produced.set(row.sessionId, { shared: true }); continue; }
      const found = await scanner.scan(cwd);
      produced.set(row.sessionId, summarizeProduced(found, (url) => { try { return host.links.prObservation(url); } catch { return null; } }));
    }
  } catch (err) {
    host.log(`PR scan failed: ${err.message}`);
  } finally {
    scanning = false;
  }
}

// The best state among a session's PR links: merged beats open beats closed.
const PR_RANK = { merged: 3, open: 2, closed: 1 };
function prFor(host, sessionId) {
  try {
    let best = null;
    for (const link of host.links.get(sessionId) || []) {
      const url = typeof link?.url === 'string' ? link.url : '';
      if (!/\/pull\/\d+/.test(url)) continue;
      const obs = host.links.prObservation(url);
      const state = obs?.state || 'open';
      if (!best || (PR_RANK[state] || 0) > (PR_RANK[best.state] || 0)) best = { state, url, number: obs?.number ?? null, title: obs?.title || null };
    }
    return best;
  } catch {
    return null;
  }
}

function stateFor(host, graph) {
  const board = boardSnapshot(graph);
  const v = view(host.stores.usage.state, board, Date.now());
  for (const row of v.weekTop) {
    row.pr = row.onBoard ? prFor(host, row.sessionId) : null;
    row.produced = produced.get(row.sessionId) || null;
  }
  // Split the week's "before tracking started" by what each session spent then.
  const state = host.stores.usage.state;
  const week = state.buckets.seven_day;
  const since = trackedSince(state, 'seven_day');
  if (week && since && spendRows) {
    const winMs = state.latest?.windows?.find((w) => w.key === 'seven_day')?.windowMs ?? 7 * 24 * 3_600_000;
    v.thisWeek = backfillUntracked(v.thisWeek, {
      rows: spendRows,
      from: week.resetsAt - winMs,
      to: since,
      cards: { ...state.cards, ...board.cards },
      taskName: (id) => taskName(id, board.taskNames, state),
    });
  }
  return {
    ...v,
    warnPercent: warnPercent(host.settings.get('warnPercent')),
    autoPausePercent: autoPausePercent(host.settings.get('autoPausePercent')),
    spend: poller.spend,
    planUsd: planUsd(host.settings.get('planUsd')),
  };
}

const getUsageBudgetTool = {
  name: 'get_usage_budget',
  description:
    'How much of the Claude account\'s 5-hour and weekly usage limits is used, where each is '
    + 'heading, and whether there is room for a big job. Returns a verdict (room, tight, wait or '
    + 'unknown) with a reason, each window\'s percentUsed, resetsAt, projectedAtReset and '
    + 'hitsLimitAt, which tasks and sessions used the current 5-hour window, and your task\'s '
    + 'budget if it has one. Check it before starting long work or spawning sub-agents. It reads '
    + 'what the Usage Limit Manager last fetched and never calls Anthropic itself; per-session '
    + 'shares are estimates.',
  inputSchema: {},
  async handler({ host, caller }) {
    const v = stateFor(host, poller.graph);
    const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
    const win = (f) => f && {
      percentUsed: f.percent,
      resetsAt: iso(f.resetsAt),
      ratePerHour: f.ratePerHour,
      projectedAtReset: f.projectedAtReset,
      hitsLimitAt: iso(f.hitsAt),
      pace: f.pace,
    };
    const board = boardSnapshot(poller.graph);
    const myTask = caller != null ? board.cards[caller]?.taskId : null;
    const budget = myTask ? v.budgets.find((b) => b.taskId === myTask) : null;
    const structuredContent = {
      ...headroom(v.forecast),
      fetchedAt: iso(v.latest?.fetchedAt),
      stale: Boolean(v.latest && !v.latest.ok),
      ...(v.latest?.error ? { error: v.latest.error } : {}),
      fiveHour: win(v.forecast.five_hour),
      weekly: win(v.forecast.seven_day),
      yourSessionShareOfFiveHour: caller != null ? (v.cardShare[caller] ?? 0) : null,
      yourTaskBudget: budget ? { percentOfWindow: budget.budget, used: budget.used, over: budget.over, action: budget.action } : null,
      thisWindowByTask: v.thisWindow.tasks.map((t) => ({ task: t.name, percent: t.pct })),
      thisWindowByModel: v.thisWindow.models.map((m) => ({ model: m.name, percent: m.pct })),
      outsideAgentWrangler: v.thisWindow.outside,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};

function handler(type, fn) {
  return {
    type: `usage-limit-manager-${type}`,
    async handler(msg, host, reply) {
      const out = await fn(msg, host);
      host.stores.usage.save();
      await host.rebuild();
      if (typeof reply === 'function') reply(out ?? { ok: true });
    },
  };
}

export default {
  id: ID,
  label: 'Usage Limit Manager',
  version: VERSION,
  description: 'Tracks your Claude 5-hour and weekly usage limits: which tasks and sessions used them, when you will run out, and history. Can pause sessions near the limit and wake them after the reset.',
  help: 'Adds a Usage view to the rail and a share-of-window pill to each Claude card. It reads the claude.ai login Claude Code already has (~/.claude/.credentials.json, or the macOS keychain) and asks Anthropic for the account\'s usage, the same figures /usage shows. Per-session shares are estimates: each rise in the limit is split between the sessions that were spending at the time, and a rise while nothing on the board was working is counted as use outside Agent Wrangler. Pausing presses Escape once in a working session and queues it; after the next reset it gets a message telling it to carry on.',
  author: 'char-mac12',
  defaultEnabled: true,
  dir,
  requires: ['board:rebuild', 'usage:read', 'links:read', 'sessions:interrupt', 'deliver'],
  engines: { wranglerApi: '^2.0.0' },
  boardApi: '^2.0.0',

  settings: [
    {
      key: 'pollMinutes',
      type: 'number',
      label: 'Refresh every (minutes)',
      help: `How often to ask Anthropic for fresh figures. Shorter gives finer per-session attribution. Empty uses ${DEFAULT_POLL_MINUTES}.`,
      placeholder: String(DEFAULT_POLL_MINUTES),
      min: 1,
      max: 60,
      step: 1,
    },
    {
      key: 'warnPercent',
      type: 'number',
      label: 'Warn at (%)',
      help: `Show the rail badge, amber meters and an alert from this share of a limit. Empty uses ${DEFAULT_WARN_PERCENT}.`,
      placeholder: String(DEFAULT_WARN_PERCENT),
      min: 1,
      max: 100,
      step: 1,
    },
    {
      key: 'autoPausePercent',
      type: 'number',
      label: 'Auto-pause at (%)',
      help: 'When the 5-hour limit reaches this, pause every working Claude session and wake them after the reset. Empty turns auto-pause off (task budgets still apply).',
      placeholder: 'Off',
      min: 1,
      max: 100,
      step: 1,
    },
    {
      key: 'planUsd',
      type: 'number',
      label: 'Your plan\'s monthly price ($)',
      help: `Used by the value meter to compare API-equivalent spend with what you pay. Empty uses ${DEFAULT_PLAN_USD} (Pro).`,
      placeholder: String(DEFAULT_PLAN_USD),
      min: 1,
      max: 10_000,
      step: 1,
    },
  ],

  stores: { usage: () => new UsageStore() },

  tools: [getUsageBudgetTool],

  handlers: [
    handler('refresh', async (msg, host) => { await poller.poll(host); }),
    handler('pause', async (msg, host) => pauseCard(host, host.stores.usage.state, boardSnapshot(poller.graph), String(msg.sessionId || ''), 'paused by you')),
    handler('unqueue', async (msg, host) => { delete host.stores.usage.state.queue[String(msg.sessionId || '')]; }),
    handler('resume', async (msg, host) => {
      const woke = await resumeQueued(host, host.stores.usage.state, boardSnapshot(poller.graph), [String(msg.sessionId || '')]);
      return { ok: true, woke: woke.length };
    }),
    handler('budget', async (msg, host) => {
      const res = setBudget(host.stores.usage.state, msg.taskId, msg.pct, msg.action || 'warn');
      if (!res.ok) throw new Error(res.error);
      return res;
    }),
  ],

  // Every ~4s rebuild: keep the poller's view of the board fresh and publish the
  // view model. Reads only.
  graph: ({ host, graph }) => {
    poller.noteGraph(graph);
    return { [STATE_KEY]: stateFor(host, graph) };
  },

  sweeps: [
    { id: 'poll', everyMs: 5_000, run: ({ host }) => poller.tick(host) },
    // Off the poll's path: a first read of a big transcript takes a while.
    { id: 'produced', everyMs: 120_000, run: ({ host }) => { refreshProduced(host); } },
  ],

  board: { client: 'public/index.js', styles: 'public/styles.css' },
};

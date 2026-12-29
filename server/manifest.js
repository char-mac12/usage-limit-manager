import { fileURLToPath } from 'node:url';
import { fetchUsage } from './usage-api.js';
import { UsageStore } from './store.js';
import { boardSnapshot, recordFetch, view, headroom } from './tracker.js';

// The extension manifest (agent-wrangler docs/extensions.md). `dir` is the repo
// root so the board half's files resolve inside `<dir>/public/`; for an installed
// copy discovery overwrites it with the real location.
export const dir = fileURLToPath(new URL('..', import.meta.url));

export const ID = 'usage-limit-manager';
export const STATE_KEY = 'usageLimitManager';
export const DEFAULT_POLL_MINUTES = 2;
export const DEFAULT_WARN_PERCENT = 75;
const MAX_BACKOFF_MS = 30 * 60_000;

export function pollMs(setting) {
  const n = Number(setting);
  return Number.isFinite(n) && n >= 1 ? n * 60_000 : DEFAULT_POLL_MINUTES * 60_000;
}

export function warnPercent(setting) {
  const n = Number(setting);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? n : DEFAULT_WARN_PERCENT;
}

// Fetch scheduling: one request in flight, the poll interval between successes,
// exponential backoff after failures (honouring a 429's Retry-After).
export function createPoller({ fetcher = fetchUsage, clock = () => Date.now() } = {}) {
  let graph = null;
  let lastAttempt = 0;
  let failures = 0;
  let notBefore = 0;
  let inflight = null;

  async function poll(host) {
    if (inflight) return inflight;
    const now = clock();
    lastAttempt = now;
    inflight = (async () => {
      const res = await fetcher({ now });
      const store = host.stores.usage;
      if (res.ok) {
        failures = 0;
        notBefore = 0;
      } else {
        failures += 1;
        const backoff = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (failures - 1));
        notBefore = now + Math.max(backoff, res.retryAfterMs || 0);
        if (failures === 1) host.log(`usage fetch failed: ${res.error}`);
      }
      recordFetch(store.state, res, boardSnapshot(graph), now);
      store.save();
      return store.state.latest;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    poll,
    // Called from the graph contributor every tick with the fresh board.
    noteGraph(g) { if (g) graph = g; },
    get graph() { return graph; },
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

const poller = createPoller();

function stateFor(host, graph) {
  const board = boardSnapshot(graph);
  return {
    ...view(host.stores.usage.state, board, Date.now()),
    warnPercent: warnPercent(host.settings.get('warnPercent')),
  };
}

const getUsageBudgetTool = {
  name: 'get_usage_budget',
  description:
    'How much of the Claude account\'s 5-hour and weekly usage limits is used, where each is '
    + 'heading, and whether there is room for a big job. Returns a verdict (room, tight, wait or '
    + 'unknown) with a reason, each window\'s percentUsed, resetsAt, projectedAtReset and '
    + 'hitsLimitAt, and which tasks and sessions used the current 5-hour window. Check it before '
    + 'starting long work or spawning sub-agents. It reads what the Usage Limit Manager last '
    + 'fetched and never calls Anthropic itself; per-session shares are estimates.',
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
    const structuredContent = {
      ...headroom(v.forecast),
      fetchedAt: iso(v.latest?.fetchedAt),
      stale: Boolean(v.latest && !v.latest.ok),
      ...(v.latest?.error ? { error: v.latest.error } : {}),
      fiveHour: win(v.forecast.five_hour),
      weekly: win(v.forecast.seven_day),
      yourSessionShareOfFiveHour: caller != null ? (v.cardShare[caller] ?? 0) : null,
      thisWindowByTask: v.thisWindow.tasks.map((t) => ({ task: t.name, percent: t.pct })),
      outsideAgentWrangler: v.thisWindow.outside,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
    };
  },
};

export default {
  id: ID,
  label: 'Usage Limit Manager',
  version: '0.1.0',
  description: 'Tracks your Claude 5-hour and weekly usage limits: which tasks and sessions used them, when you will run out, and history.',
  help: 'Adds a Usage view to the rail and a share-of-window pill to each Claude card. It reads the claude.ai login Claude Code already has (~/.claude/.credentials.json, or the macOS keychain) and asks Anthropic for the account\'s usage, the same figures /usage shows. Per-session shares are estimates: each rise in the limit is split between the sessions that were spending at the time, and a rise while nothing on the board was working is counted as use outside Agent Wrangler.',
  author: 'char-mac12',
  defaultEnabled: true,
  dir,
  requires: ['board:rebuild'],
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
      help: `Show the rail badge and amber meters from this share of a limit. Empty uses ${DEFAULT_WARN_PERCENT}.`,
      placeholder: String(DEFAULT_WARN_PERCENT),
      min: 1,
      max: 100,
      step: 1,
    },
  ],

  stores: { usage: () => new UsageStore() },

  tools: [getUsageBudgetTool],

  handlers: [{
    type: 'usage-limit-manager-refresh',
    async handler(msg, host) {
      await poller.poll(host);
      await host.rebuild();
    },
  }],

  // Every ~4s rebuild: keep the poller's view of the board fresh and publish the
  // view model. Pure reads only.
  graph: ({ host, graph }) => {
    poller.noteGraph(graph);
    return { [STATE_KEY]: stateFor(host, graph) };
  },

  sweeps: [{ id: 'poll', everyMs: 30_000, run: ({ host }) => poller.tick(host) }],

  board: { client: 'public/index.js', styles: 'public/styles.css' },
};

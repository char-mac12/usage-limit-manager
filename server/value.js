// The value meter: Agent Wrangler's own API-equivalent spend figures (what the
// same usage would have cost on the API), summed for this month and the last 30
// days, from host.usage.byCard(). The day keys are UTC dates.

const DAY = 24 * 60 * 60 * 1000;

function utcDate(d) {
  return d.toISOString().slice(0, 10);
}

export function spendSummary(rows, now = new Date()) {
  const month = utcDate(now).slice(0, 7);
  const since = utcDate(new Date(now.getTime() - 29 * DAY));
  let monthUsd = 0;
  let last30Usd = 0;
  let estimatedUsd = 0;
  for (const row of rows || []) {
    for (const [day, d] of Object.entries(row?.days || {})) {
      const usd = Number(d?.usd) || 0;
      if (day.startsWith(month)) monthUsd += usd;
      if (day >= since) {
        last30Usd += usd;
        estimatedUsd += Number(d?.estimatedUsd) || 0;
      }
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return { month, monthUsd: r2(monthUsd), last30Usd: r2(last30Usd), estimatedUsd: r2(estimatedUsd) };
}

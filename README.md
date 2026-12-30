# Usage Limit Manager

An [Agent Wrangler](https://github.com/PortSwigger/agent-wrangler) extension for people on a Claude subscription (Pro or Max).

## What this does

On a subscription, the real limit isn't money: it's the **5-hour** and **weekly** usage windows. Agent Wrangler shows what each session would have cost on the API, but not how close you are to being cut off, or which session got you there. This extension adds a **Usage** tab that:

- shows both limits live, with a forecast of when you'll run out at the current pace,
- works out which tasks and sessions used each window, and what they shipped for it,
- lets you set a budget per task, and pause sessions until the limit resets (by hand, on a budget, or automatically at a level you choose), then wakes them up again afterwards.

![The limits, the current 5-hour window and the week](docs/overview.png)

*Screenshots use made-up projects and numbers.*

## What you get

**A Usage view in the rail:**

- **Meters** for both limits, each with a marker showing how far through the window you are, the reset time and a forecast ("at this pace you run out around 3:40pm, 1h 20m before it resets"). The weekly meter also shows how last week went. The first 30 minutes of a 5-hour window, and the first 12 hours of a weekly one, show progress without a forecast: the rate that early is mostly noise.
- **Value this month:** the API-equivalent cost of your Agent Wrangler sessions compared with what your plan costs ("$143, 7× your $20 plan").
- **Charts of the current 5-hour window and the current week:** used % over time, with a dotted projection to the reset and the warning and 100% lines.
- **Live now:** the sessions using the limit right now and how fast (% per hour), each with a **Pause until reset** button.
- **Paused until the reset:** sessions waiting for the window to refresh, with **Resume now** and **Forget**.
- **Who used this window:** one bar showing how much of the 5-hour limit has gone, split by task, so the parts add up to the total. Under it, a table of each task's share (with the sessions behind it) and the split by model. Each task can have a **budget**: a share of one 5-hour window that either **warns** you or **pauses** the task when it's passed. The table shows progress against it ("19% of 30% · warns").
- **Who used this week:** the same for the weekly limit.

![Live now, and who used this window and this week, with task budgets](docs/who.png)

- **Hungriest sessions this week**, with the pull requests each one opened and how many merged. These are read from the session's own transcript, so they're found even when Agent Wrangler didn't record a PR link.

![Hungriest sessions and their PRs](docs/hungriest.png)

- **Your week in 5-hour windows:** each day as a timeline of the windows you opened and how full each got, plus how many windows' worth each task used.
- **When you use Claude:** a heatmap of usage by weekday and hour over the last 4 weeks.
- **History:** one bar per closed 5-hour window, red where you hit the limit. Hover over a bar to see what used it.

![Your week in 5-hour windows, and the usage heatmap](docs/week.png)

**Elsewhere on the board:**

- **A rail badge** with the highest limit's percentage once either limit passes the warning level.
- **Alerts** in the board's notifications:
  - When a limit passes the warning level, and when it passes 90%. The 90% alert stays up until you dismiss it.
  - When a task goes over its budget.
  - When a session is paused automatically.
  - When the 5-hour window resets after a busy window.
- **A pill on each Claude card:** `5h 12%` (its share of the current window), or `⏸ until reset` while it's paused.
- **A `get_usage_budget` tool for agents.** It answers *room*, *tight* or *wait*, with a reason, the session's own share, and its task's budget, so an agent can check before starting long work or spawning sub-agents.

## Pausing

A pause presses Escape once in a session that's working and queues the session. When the 5-hour window resets (or the weekly one, if that's what ran out), each queued session that is idle gets the message *"Your Claude usage window has reset… Carry on with what you were doing."* A session someone has already restarted is just taken off the queue. Sessions are paused:

- when you press **Pause until reset**,
- when a task with a **Pause** budget goes over it (only that task's working sessions are paused),
- when the 5-hour limit reaches **Auto-pause at (%)**, if you've set it. Then every working Claude session is paused.

Each session is paused at most once per window, so you can carry on by hand.

## How shares are worked out

Anthropic reports usage for the whole account, not for each session. Every time the extension fetches the figures (every 2 minutes by default), it works out how much the limit went up since the last fetch and splits that rise between the Claude sessions that were spending during that time, in proportion to how much each one spent. If the limit went up while nothing on the board was spending, the rise counts as **Outside Agent Wrangler** (for example claude.ai chat, or another machine). Anything used before the extension first saw a window counts as **Before tracking started**. For the weekly limit, that part is then split between sessions by what each one spent in that stretch, according to Agent Wrangler's own daily spend records. Those figures are marked ≈. All per-session figures are estimates. A shorter refresh interval gives finer attribution.

Codex sessions aren't counted. Their limits belong to a ChatGPT plan, which this extension doesn't read.

## Where the numbers come from

The extension calls the endpoint Claude Code's own `/usage` command reads (`https://api.anthropic.com/api/oauth/usage`), using the claude.ai login Claude Code already has: `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR`), or the login keychain on macOS. It only reads the login and never refreshes it, because any running Claude session keeps it fresh. The token is sent only to `api.anthropic.com`. The endpoint is undocumented, so it may change.

The value meter uses Agent Wrangler's own spend figures (`usage:read`). PRs come from each session's Claude Code transcripts (`~/.claude/projects/…`), with their state from Agent Wrangler's PR records (`links:read`).

State is kept in `<AW_DATA_DIR>/usage-limit-manager.json` (by default `~/.agent-wrangler/usage-limit-manager.json`). Uninstalling the extension doesn't delete this file.

## Settings

Under **Settings → Extensions → Usage Limit Manager**:

- **Refresh every (minutes):** default 2.
- **Warn at (%):** when the badge, amber meters and first alert start. Default 75.
- **Auto-pause at (%):** pause every working Claude session when the 5-hour limit reaches this. Empty (the default) turns it off.
- **Your plan's monthly price ($):** used by the value meter. Default 20 (Pro).

## Install

In Agent Wrangler, open **Settings → Extensions → + Add extension → Git URL**, paste this repository's `https://` URL, and consent to the capabilities it asks for:

| Capability | What it's for |
| --- | --- |
| `board:rebuild` | Refreshing the board straight after a change |
| `usage:read` | The value meter |
| `links:read` | PR states for the hungriest sessions |
| `sessions:interrupt` | Pausing a working session (one Escape) |
| `deliver` | Waking a paused session after the reset |

## Develop

```
npm test
```

To try it on a separate dev instance, copy this directory (don't symlink it) to `<AW_DATA_DIR>/extensions/usage-limit-manager`, then start Agent Wrangler with that `AW_DATA_DIR` and a separate `AW_PORT`.

## Licence

Apache-2.0, see `LICENSE` and `NOTICE`.

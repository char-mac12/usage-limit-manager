# Usage Limit Manager

An [Agent Wrangler](https://github.com/PortSwigger/agent-wrangler) extension for people on a Claude subscription (Pro or Max). It tracks your **5-hour** and **weekly** usage limits and shows which tasks and sessions used them, when you'll run out at your current pace, and how your usage has looked over time.

## What you get

- **A Usage view in the rail.**
  - A meter for each limit, with a marker showing how far through the window you are.
  - The reset time for each limit, and a forecast such as "at this pace you run out around 3:40pm, 1h 20m before it resets".
  - **This 5-hour window:** the share of the limit each task and session used.
  - **This week:** the same split per task.
  - **History:** one bar per closed 5-hour window, red where you hit the limit. Hover over a bar to see what used it.
- **A rail badge** with the highest limit's percentage, once either limit passes the warning level (75% by default).
- **A pill on each Claude card** (`5h 12%`) showing that session's share of the current 5-hour window.
- **A `get_usage_budget` tool for agents.** It answers *room*, *tight* or *wait*, with a reason, so an agent can check before starting long work or spawning sub-agents.

## How shares are worked out

Anthropic reports usage for the whole account, not for each session. Every time the extension fetches the figures (every 2 minutes by default), it works out how much the limit went up since the last fetch and splits that rise between the Claude sessions that were spending during that time, in proportion to how much each one spent. If the limit went up while nothing on the board was spending, the rise counts as **Outside Agent Wrangler** (for example claude.ai chat, or another machine). Anything used before the extension first saw a window counts as **Before tracking started**. All per-session figures are estimates. A shorter refresh interval gives finer attribution.

Codex sessions aren't counted. Their limits belong to a ChatGPT plan, which this extension doesn't read.

## Where the numbers come from

The extension calls the endpoint Claude Code's own `/usage` command reads (`https://api.anthropic.com/api/oauth/usage`), using the claude.ai login Claude Code already has: `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR`), or the login keychain on macOS. It only reads the login and never refreshes it, because any running Claude session keeps it fresh. The token is sent only to `api.anthropic.com`. The endpoint is undocumented, so it may change.

State is kept in `<AW_DATA_DIR>/usage-limit-manager.json` (by default `~/.agent-wrangler/usage-limit-manager.json`). Uninstalling the extension doesn't delete this file.

## Settings

Under **Settings → Extensions → Usage Limit Manager**:

- **Refresh every (minutes):** default 2.
- **Warn at (%):** when the badge and amber meters start. Default 75.

## Install

In Agent Wrangler, open **Settings → Extensions → + Add extension → Git URL**, paste this repository's `https://` URL, and consent to its one capability, `board:rebuild`.

## Develop

```
npm test
```

To try it on a separate dev instance, copy this directory (don't symlink it) to `<AW_DATA_DIR>/extensions/usage-limit-manager`, then start Agent Wrangler with that `AW_DATA_DIR` and a separate `AW_PORT`.

## Licence

Apache-2.0, see `LICENSE` and `NOTICE`.

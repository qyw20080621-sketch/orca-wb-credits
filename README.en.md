# WorkBuddy Credits for Orca

[简体中文](README.md) · **English**

See your WorkBuddy credit balance and this conversation's usage right in [Orca](https://orca.dev)'s status bar and sidebar panel. Everything is read locally — no network.

![preview](docs/preview.svg)

- **Status bar**
  - `WB xx%` — remaining WorkBuddy credits (most-recently-active account; configurable)
  - `Sess 18c · 6.3M tok · 91t/s` — this conversation: credits · tokens · speed
- **Sidebar panel**
  - **This conversation (exact)** — credits (incl. sub-agents), tokens in/out, cache hit, speed, first-token latency, turns
  - **Today** — credits, cost, tokens, cache hit, average speed, first-token latency
  - **By model (today)**
  - **7-day trend** — daily credits → click to switch daily cost / daily tokens
  - **By model (7 days)**
  - **Recent requests** — per turn: time / model / in-out / hit / speed / first token / credits
  - **Credit balances** — per WorkBuddy account with reset times

## Data sources

- **Local Magpie API** (default `http://127.0.0.1:3425`)
  - `/v1/magpie/quotas` — per-account remaining credits
  - `/v1/magpie/usage?period=today` / `?period=7d` — today totals, per-model, 7-day trend
- **Local CodeBuddy session logs** — `~/.codebuddy/projects/<proj>/<sessionId>.jsonl`
  - Exact per-turn credits (incl. sub-agents), tokens, first-token latency (`time_to_first_token_ms`), total duration (`duration_ms`) → speed, cache hit

## Requirements

- **Orca** and **CodeBuddy** installed (provides `~/.codebuddy/projects` logs)
- **Magpie** running on `127.0.0.1:3425` (today/trend/balance come from it)
- The plugin is `trusted-worker` (runs in a local Node process); installing requires a one-time approval

## Install

### From the marketplace / Release (no login)
```bash
orca plugin install owner/repo@v0.2.0
```
Or download `wb-credits-0.2.0.zip` from the Release page and install the unpacked folder:
```bash
orca plugin install "/path/to/wb-credits"
```
Or in Orca: Settings → Plugins → Install from Git / Folder.

The first install asks you to approve the `trusted-worker` plugin — confirm it.

## Settings

Settings → Plugins → **WorkBuddy Credits**:

| Key | Description | Default |
| --- | --- | --- |
| `endpoint` | Magpie API URL | `http://127.0.0.1:3425` |
| `provider` | Provider to track | `workbuddy` |
| `account` | Fixed account name; empty = most recent | empty |
| `metric` | Status bar metric: `remaining`% / `used`% / `absolute` credits | `remaining` |
| `interval` | Refresh interval (seconds) | `30` |

## Notes & limitations

- This conversation / per-turn data comes from local session logs — **exact**; sub-agent credits are attributed to their turn via `conversationRequestId`.
- Today / trend / balance come from Magpie's period aggregates. If Magpie is down, the status bar shows `WB ✕` instead of crashing.
- Magpie does not expose per-model × per-day data, so the trend is drawn from daily totals and model detail is shown as a separate table.
- Multiple accounts default to the most recently active; set an account name to pin one.

## License

MIT © 2026 Owen_Q+DSH

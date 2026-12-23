# Configuration

Tuning knobs are declared the way the harness is - and none of them is
required. Precedence per knob: per-call `_meta.winch.config` > constructor
`{ config }` (`createStore`, `--config JSON|PATH` on `mcp`/`serve`/`watch`)
> `WINCH_*` env > code default. Every knob has a default, so a server with no
overrides starts with dispatch enabled.

| knob | env | default |
|---|---|---|
| Claim lease | `WINCH_LEASE_SECONDS` | 1800 (30 min) |
| Sweeper max attempts | `WINCH_MAX_ATTEMPTS` | 3 |
| Gate-wait thresholds | `WINCH_GATE_WAIT_LEVELS` | 24h / 72h |
| Event history limit (dispatch boot catch-up batch) | `WINCH_EVENT_HISTORY_LIMIT` | 200 |
| Dispatch port / poll / lease sweep | `WINCH_DISPATCH_PORT` / `WINCH_DISPATCH_INTERVAL_MS` / `WINCH_DISPATCH_SWEEP_MS` | 38293 / 1000 / 30000 ms |
| Dispatch caps per harness / global | `WINCH_DISPATCH_HARNESS_MAX` / `WINCH_DISPATCH_GLOBAL_MAX` | 8 / 16 |
| Running wake children per consumer | `WINCH_DISPATCH_WAKE_MAX` | 8 |
| Dispatch consumer heartbeat TTL | `WINCH_DISPATCH_CONSUMER_TTL_MS` | 90000 ms |
| Offer TTL / base backoff / max backoff / attempts | `WINCH_DISPATCH_OFFER_MS` / `WINCH_DISPATCH_OFFER_BACKOFF_MS` / `WINCH_DISPATCH_OFFER_MAX_BACKOFF_MS` / `WINCH_DISPATCH_OFFER_MAX_ATTEMPTS` | 120000 / 30000 / 300000 ms / 5 |
| Delivery base backoff / max / attempts / failure threshold / claim lease | `WINCH_DISPATCH_DELIVERY_BACKOFF_MS` / `WINCH_DISPATCH_DELIVERY_MAX_BACKOFF_MS` / `WINCH_DISPATCH_DELIVERY_MAX_ATTEMPTS` / `WINCH_DISPATCH_DELIVERY_FAILURE_THRESHOLD` / `WINCH_DISPATCH_DELIVERY_LEASE_MS` | 30000 / 300000 ms / 5 / 4 / 300000 ms |
| Webhook delivery timeout | `WINCH_WEBHOOK_TIMEOUT_MS` | 3000 ms |
| Dispatch management auth | `WINCH_DISPATCH_TOKEN` | unset (loopback) |
| MCP HTTP port | `WINCH_MCP_HTTP_PORT` | 38292 |
| MCP HTTP proxied Host allowlist (comma-separated hostnames) | `WINCH_ALLOWED_HOSTS` | unset (loopback, IP literals and the bound host only) |
| DB path | `WINCH_DB` | `~/.winch/store.sqlite` |
| Daemon and operator bearer (`/mcp`, `/operator/*`) | `WINCH_BEARER` | required (daemon refuses to start without it) |
| Operator audit log | `WINCH_OPERATOR_AUDIT_LOG` | `operator-audit.jsonl` beside `WINCH_DB` |
| Scan limits | `WINCH_SCAN_LIMIT` / `WINCH_CANDIDATES` / `WINCH_BLOCKED_LIMIT` | 50 / 5 / 20 |
| Dep cycle-check cap | `WINCH_DFS_NODES` | 500 nodes |
| Note caps | `WINCH_NOTE_{PROGRESS,RESULT,REASON,ARTIFACT}_LIMIT` | 2000 / 4000 / 1000 / 500 |
| Artifacts per done | `WINCH_MAX_ARTIFACTS` | 50 |

`serve --mcp http` requires `WINCH_BEARER`; `/operator/*` shares that bearer
and the same local-only Host/Origin guard. The TUI connects only to this HTTP
daemon; a stdio-only daemon exposes no `/operator/*` routes.
`WINCH_OPERATOR_AUDIT_LOG` overrides the audit JSONL path; otherwise
`operator-audit.jsonl` is written beside the resolved store DB. Operator
identity headers, route limits and action contracts are documented in
[Operator API](operator-api.md); TUI setup, views and keybindings in
[Operator TUI](../plugins/server/tui/winch/README.md).

Capability settings are not tuning knobs and have no env form: they live in
`config_json` on the capability row, written with `winch capability set`, which
refuses settings the capability cannot honor (an unknown key, a relative root).
See [capabilities](../src/capabilities/README.md).

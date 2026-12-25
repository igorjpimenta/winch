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
| MCP HTTP auth | `WINCH_BEARER` | required to serve HTTP; the sole authentication gate |
| MCP profiles | `~/.winch/profiles.yaml` | absent file = unrestricted with a warning; loaded profiles scope each request and may declare `ask` approvals, see [profiles](../src/profiles/README.md) |
| Profile token header | `X-Winch-Profile-Token` | required when profiles load; hashed credentials minted with `winch profile token add` |
| DB path | `WINCH_DB` | `~/.winch/store.sqlite` |
| Scan limits | `WINCH_SCAN_LIMIT` / `WINCH_CANDIDATES` / `WINCH_BLOCKED_LIMIT` | 50 / 5 / 20 |
| Dep cycle-check cap | `WINCH_DFS_NODES` | 500 nodes |
| Note caps | `WINCH_NOTE_{PROGRESS,RESULT,REASON,ARTIFACT}_LIMIT` | 2000 / 4000 / 1000 / 500 |
| Artifacts per done | `WINCH_MAX_ARTIFACTS` | 50 |
| Approval owner confidence threshold / poll TTL / risk gate | `WINCH_APPROVAL_CONFIDENCE_THRESHOLD` / `WINCH_APPROVAL_POLL_TTL_MS` / `WINCH_APPROVAL_RISK_GATE` | 0.8 (0..1) / 600000 ms (10m) / true |

Capability settings are not tuning knobs and have no env form: they live in
`config_json` on the capability row, written with `winch capability set`, which
refuses settings the capability cannot honor (an unknown key, a relative root).
See [capabilities](../src/capabilities/README.md).

Ask-gated MCP approvals read three knobs: the owner confidence threshold
(`WINCH_APPROVAL_CONFIDENCE_THRESHOLD`, 0..1, default 0.8), the poll TTL for
owner and mirror stages (`WINCH_APPROVAL_POLL_TTL_MS`, default 10m), and the
deterministic destructive-risk gate (`WINCH_APPROVAL_RISK_GATE`, default true).
Owner polls below the threshold, explicit owner `escalate`/`needsHuman`, a
risk-gate escalation for an approved destructive call, TTL expiry, a missing
owner or an unroutable owner harness escalate to a human; mirror TTL expiry
finalizes with the human decision. The risk gate escalates approved calls whose
capability verb `risk` metadata marks them destructive (repo force
checkout/bind, non-dry-run prune, `backlog_drop`; unannotated capability verbs
fail safe to human review); an owner deny stays final. Runtime endpoint rows in
`mcp_runtime_endpoints` are written when the HTTP server starts and removed
when it closes; final approval decisions wake the waiting HTTP call through the
fixed loopback path `POST /internal/approvals/notify`. Approval telemetry is
available with `winch hitl stats [--since-ms N]`; the owner policy version and
rollback procedure are in
[Lifecycle → Approval risk metadata, telemetry and rollback](lifecycle.md#approval-risk-metadata-telemetry-and-rollback).

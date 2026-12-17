# Operator API

The operator REST + SSE surface runs on the winch HTTP daemon on the same port
as `/mcp` (`WINCH_MCP_HTTP_PORT`, default `38292`). It serves the local-only
operator console (`@igorjpimenta/winch-tui`) without opening the SQLite store
directly; the agent MCP tools stay unchanged.

TUI setup, views and keybindings: [Operator TUI](../packages/winch-tui/README.md).

## Daemon setup

`winch serve --mcp http` requires `WINCH_BEARER` to start, and the operator
routes on `/operator/*` use that same bearer. This is acceptable because the
v1 console is local-only; remote access remains out of scope.

```sh
export WINCH_BEARER="$(openssl rand -hex 32)"
winch serve --mcp http --port 38292
```

- `/mcp` and `/operator/*` both authenticate with `WINCH_BEARER`; there is no
  separate operator token.
- `/operator/*` uses the same local-only Host/Origin guard as `/mcp`
  (`localRequest`); a non-local `Host` or mismatched `Origin` returns
  `403 forbidden`. There is no CORS and tokens are never accepted in URLs or
  query strings.
- Operator actions write an append-only JSONL audit log at
  `operator-audit.jsonl` beside the store database, overridable with
  `WINCH_OPERATOR_AUDIT_LOG`. See [Audit](#audit).

## Identity headers

Every operator REST and SSE request must send the daemon bearer plus exactly
one agent and one session header:

```
Authorization: Bearer <WINCH_BEARER>
X-Winch-Operator-Agent: operator
X-Winch-Operator-Session: ses_tui_...
```

Missing, duplicate, malformed, or reserved values (`human`,
`human_in_the_loop`, invalid layers) return `400 invalid_identity`. The server
fixes the harness to `winch-tui` and stamps actor `winch-tui:<agent>` on item
events and audit rows. Action bodies never carry an actor. The labels are
supplied by the token holder for per-run attribution, not a login system.

## Operator routes

All responses are JSON except the SSE stream. Errors use:

```json
{ "error": { "code": "...", "message": "...", "extra": "..." } }
```

Read endpoints:

| Route | Returns |
|---|---|
| `GET /operator/queues?limit=20` | `{ cursor, limit, readyTotal, hitlTotal, ready, hitl }`; ready default 20, cap 200; HITL rows include artifacts and parked parents |
| `GET /operator/backlog?epicId=ID` | `{ cursor, epics }`; epics → stories → tasks with deps, artifacts, and up to 10 recent events per item |
| `GET /operator/dispatch?deliveryLimit=100` | `{ cursor, summary, webhooks, deliveries, admissions }`; summary carries full-table counts; webhook bearers are redacted; delivery limit default 100, cap 500 |
| `GET /operator/activity?usageLimit=200&attemptLimit=200` | `{ cursor, liveAttempts, attempts, sessions, usage, usageSummary }`; liveAttempts is the complete live set; history and usage are bounded |
| `GET /operator/search?q=TEXT&limit=20` | `{ cursor, query, limit, items }`; `q` 1–100 chars, `limit` 1–50; case-insensitive ID/title match; active items before terminal, then updated descending; metadata only |
| `GET /operator/events?since=N&limit=200` | `{ cursor, events }`; envelopes after cursor `N`; limit default 200, cap 1000 |
| `GET /operator/capabilities` | `{ cursor, capabilities }`; each capability has `name`, `enabled`, `appliesTo`, `summary`, and sorted `verbs` with `verb`, `class`, `network`, `summary`, `args` schema |
| `GET /operator/stream?since=N` | SSE stream (see below) |

Action endpoints (`POST /operator/actions/<action>`) return
`200 { ok: true, result }` on success:

| Action | Body | Behavior |
|---|---|---|
| `hitl-resolve` | `{ taskId, note? }` | closes a non-terminal HITL child and frees parked parents; note defaults to `resolved by operator` |
| `resume` | `{ taskId }` | resumes a blocked/resumable gate |
| `assign` | `{ id, agent, harness?, tags? }` | tasks only; blank/null `agent` unassigns; `human` maps to `human` / `human_in_the_loop`; non-human assignment requires `harness`; `tags` replaces assignment tags; in-progress reassign refused; returns `warning: { code: "no_route" }` when no route matches |
| `webhook-test` | `{ topic?, harness?, id? }` | pings matching endpoints; result is `{ ok: true, allOk, results }` where failed targets are rows with `ok: false`; bearer never returned |
| `webhook-revoke` | `{ topic?, id }` | removes one endpoint; topic defaults to `dispatch` |
| `capability-verb` | `{ capability, verb, itemId?, args? }` | invokes a declared capability or plugin verb after validating capability, verb, enabled state, item and args schema; returns the verb handler result |

`capability-verb` is the generic repo/plugin action surface: there are no
hardcoded merge or release actions on the operator API. The daemon looks up
the capability module registered in the store, checks that the verb is
declared in its metadata, that the capability is enabled, that item-scoped
verbs received an existing `itemId`, and that `args` satisfy the verb's
declared schema. The handler receives the operator identity
(`harness: "winch-tui"`, agent/session headers) and the verb class. Unknown
capabilities return `404 not_found`; malformed or undeclared verbs and args
return `400 invalid_args`; disabled capabilities and handler refusals return
`409 refused`. Repo and GitHub plugin verbs are item/worktree-scoped; `GET
/operator/capabilities` is the machine-readable catalog of enabled state,
verbs, and args schemas. Long-running verbs execute asynchronously in the
daemon process, so MCP, SSE and `/health` remain responsive; a client
disconnect does not cancel it.

Error codes: `400 invalid_body` / `invalid_args` / `invalid_identity`,
`401 unauthorized`, `403 forbidden`, `404 not_found`, `405 method_not_allowed`,
`409 refused`, `503 operator_disabled` / `audit_unavailable`,
`500 internal_error`.

## SSE stream

`GET /operator/stream` uses the same auth and identity headers. The TUI
bootstraps from the minimum `cursor` in its snapshots and connects with
`Last-Event-ID` (preferred) or `?since=<cursor>`.

- `event: hello` — `{ cursor }`; no SSE `id`.
- `event: item` — one stored event envelope (`includeArtifacts: false`) with
  SSE `id` set to `item_events.id`. In-process writes fan out immediately;
  a cursor catch-up covers writes from other processes.
- `event: invalidate` — `{ scopes }` for non-item tables
  (`dispatch`, `activity`); no SSE `id`. Emitted by a 500 ms change detector
  over webhooks, deliveries, admissions, attempts and usage.
- `event: reset` — `{ reason, cursor }`; no SSE `id`. Sent when the requested
  cursor is ahead of the latest event, invalid, or replay exceeds the
  5,000-event cap. Replay and reset happen after `hello`.
- `: heartbeat` — comment every 15 s; clients mark the stream degraded after
  30 s of silence. Slow clients whose write buffer exceeds 256 KiB are
  disconnected.

Clients dedupe item rows by event id and refetch affected scopes on
`invalidate` (all snapshots on `reset`).

## Audit

Every `POST /operator/actions/*` attempt appends JSONL records to
`operator-audit.jsonl` beside `WINCH_DB` (or `WINCH_OPERATOR_AUDIT_LOG`):

- A mutating action appends a `start` line synchronously before changing
  state. If that append fails, the action is refused with
  `503 audit_unavailable` and nothing runs.
- A `result` line shares the same `requestId` and carries status, code,
  duration, and a compact summary. Auth/validation failures are recorded as a
  single `result` line. A result-append failure after execution returns `500`
  with the outcome while the start line remains as evidence.
- Records include `at`, `requestId`, `phase`, `actor`, `agent`, `session`,
  `action`, target/args, `status`, `code`, `durationMs`, and summary. Keys
  matching authorization/bearer/token/secret/password/cookie are stripped,
  and credentials embedded in `http(s)://user:pass@host` URLs are removed.
- No rotation is built in; rotate or truncate with external tooling.

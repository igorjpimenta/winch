# Operator TUI and operator API

`winch-tui` is an operator console for a running winch HTTP daemon. It reads
snapshots and acts through a token-gated REST + SSE surface on the same HTTP
port as `/mcp` (`WINCH_MCP_HTTP_PORT`, default `38292`). It never opens the
SQLite store directly, and the agent MCP tools stay unchanged.

## Daemon setup

`winch serve --mcp http` still requires `WINCH_BEARER` to start. Enable the
operator routes by also setting a dedicated `WINCH_OPERATOR_TOKEN`:

```sh
export WINCH_BEARER="$(openssl rand -hex 32)"          # existing /mcp bearer
export WINCH_OPERATOR_TOKEN="$(openssl rand -hex 32)"  # operator routes only
winch serve --mcp http --port 38292
```

- The two tokens are not interchangeable. `/mcp` accepts only
  `WINCH_BEARER`; `/operator/*` accepts only `WINCH_OPERATOR_TOKEN`.
- If `WINCH_OPERATOR_TOKEN` is unset, `/operator/*` returns
  `503 operator_disabled`; `/mcp` keeps working.
- `/operator/*` uses the same local-only Host/Origin guard as `/mcp`
  (`localRequest`); a non-local `Host` or mismatched `Origin` returns
  `403 forbidden`. There is no CORS and tokens are never accepted in URLs or
  query strings.
- Operator actions write an append-only JSONL audit log at
  `operator-audit.jsonl` beside the store database, overridable with
  `WINCH_OPERATOR_AUDIT_LOG`. See [Audit](#audit).

## Identity headers

Every operator REST and SSE request must send the operator bearer plus exactly
one agent and one session header:

```
Authorization: Bearer <WINCH_OPERATOR_TOKEN>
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

The TUI reconnects with exponential backoff (500 ms → 5 s), dedupes item rows
by event id, and refetches affected scopes with a 200 ms debounce on
invalidate (all snapshots on reset). There is no TUI polling timer.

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

## TUI package

`packages/winch-tui` (`@igorjpimenta/winch-tui`) is an OpenTUI + SolidJS
terminal app.

Requirements: Bun `>=1.3.14` or Node `>=26.4` at runtime (OpenTUI 0.9.18).
The rest of winch remains Node 22+.

From a checkout:

```sh
cd packages/winch-tui
bun install
bun run build
WINCH_OPERATOR_TOKEN=... ./bin/winch-tui.js --url http://127.0.0.1:38292
```

Published install (when available): `npm install -g @igorjpimenta/winch-tui`.

Configuration is environment/flags only, with no config file:

| Setting | Meaning |
|---|---|
| `WINCH_OPERATOR_TOKEN` | required operator bearer; never accepted as a CLI flag |
| `WINCH_OPERATOR_AGENT` | optional agent label for `X-Winch-Operator-Agent` (default `operator`) |
| `--url <base>` | daemon base URL (default `http://127.0.0.1:38292`; no query, fragment or credentials) |

Each TUI run generates a random session id sent as `X-Winch-Operator-Session`.
Missing token, unreachable daemon, `401`, `400 invalid_identity`, or
`503 operator_disabled` show a full-screen startup error with retry before the
console opens.

### Views and keys

Views are ordered by operator job: `1 Queues` (home), `2 Backlog`,
`3 Dispatch`, `4 Activity`, `5 Events`. The first load lands on
`Queues › HITL` when `hitlTotal > 0`, otherwise `Queues › Ready`; that choice
is made once per run. Numbered top tabs carry badges (`Queues` ready + HITL,
`Dispatch !N` suspect endpoints + dead deliveries, `Activity` live attempts,
`Events ●` unseen events). Active sub-tabs: Queues `Ready | HITL`; Dispatch
`Endpoints | Deliveries | Admissions`; Activity `Live | Attempts | Usage`.

At 100 columns or wider, item detail sits in a side pane; below 100 columns,
`Enter`/`Tab` opens a full-screen detail overlay and `Esc` restores the list
with selection intact.

| Context | Keys |
|---|---|
| Global (root) | `Ctrl+P` command palette (fuzzy view/sub-tab/action/utility/item jumps via `/operator/search`), `?` help, `q` quit, `Ctrl+C` cancel dialog/input (quit only at root), `Ctrl+R` retry failed fetches/reconnect stream |
| Navigation | `1`–`5` views, `[`/`]` cycle sub-tabs, `j`/`k` or arrows move, `PgUp`/`PgDn`/`Home`/`End`, `Tab` focus/detail, `Enter` open detail, `Alt+←`/`Alt+→` jump history (cap 50), `/` filter, `s` cycle status filter, `x` clear filters |
| Queues | `r` resolve HITL (optional note), `g` resume gate (confirm), `a` assign/unassign task (tags), `c` run a capability verb (repo/plugin) |
| Backlog | `h`/`l` or left/right fold/expand, `e` epic picker, `t` toggle terminal items |
| Dispatch | `w` test selected endpoint (per-target results; failures offer revoke), `W` revoke with confirmation |
| Activity | Inspect live attempts, attempts/history, usage totals |
| Events | `p` pause/resume ingestion (pause buffers), `f` follow tail, `Enter` event detail; item links jump to Backlog with history |
| Dialogs/inputs | `Esc` pops one layer, `Enter` submits/runs, `Tab`/`Shift+Tab` next/previous field, arrows move selection; typing in a field never fires view shortcuts |

Action forms are confirmation steps; repeat submission is blocked per
action+target while a request is in flight. `Esc` may return to the console
while the daemon request continues; completion toasts and SSE updates follow.
Failures stay verbatim in the dialog, or in a persistent banner if the dialog
was dismissed. The capability dialog lists verbs from the bootstrap
`/operator/capabilities` snapshot, prefills the selected row's id as `itemId`,
takes a JSON object for `args`, and validates required fields and JSON syntax
before posting; the daemon validates the capability/verb schema, enabled
state, item, and args.

### Runtime notes and limits

- OpenTUI `0.9.18` requires Bun or Node 26.4+; `scripts/build.mjs` uses the
  Bun Solid plugin to compile `src/` to `dist/cli.js`, and `bin/winch-tui.js`
  prefers Bun when present, otherwise Node 26.4+.
- TUI v1 is local-only: no stdio mode, direct SQLite/offline mode, record
  authoring, per-user login, or Tailscale/remote access. Remote access is
  deferred to a separate plugin scope.
- Tests: `node --test test/*.test.js` (pure modules) and
  `bun test test/*.spec.tsx` (render tests via OpenTUI test renderer);
  `npm test` in the package runs both. From the repo root, `npm test` runs
  the winch backend suite.

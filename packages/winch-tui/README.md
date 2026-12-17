# @igorjpimenta/winch-tui

**Promise.** Operator console for a running winch HTTP daemon: snapshots and
guarded actions over `/operator/*` REST + SSE, without opening the SQLite store
directly.

`winch-tui` is an OpenTUI + SolidJS terminal app. It talks only to
`/operator/*` on the same HTTP port as `/mcp` (`WINCH_MCP_HTTP_PORT`, default
`38292`), using the daemon's `WINCH_BEARER`; the agent MCP tools stay
unchanged. The console is local-only: it shares that bearer with `/mcp` and
keeps the daemon's local Host/Origin guard.

## Requirements

- Running winch HTTP daemon: `winch serve --mcp http` with `WINCH_BEARER` set
  (the daemon refuses to start without it). A stdio-only daemon exposes no
  `/operator/*` routes.
- Bun `>=1.3.14` or Node `>=26.4` (OpenTUI `0.9.18`); the rest of winch remains
  Node 22+.

## Install and run

Start the daemon with the shared bearer:

```sh
export WINCH_BEARER="$(openssl rand -hex 32)"
winch serve --mcp http --port 38292
```

Published package:

```sh
npm install -g @igorjpimenta/winch-tui
WINCH_BEARER=... winch-tui --url http://127.0.0.1:38292
```

From this repo:

```sh
cd packages/winch-tui
bun install
bun run build
WINCH_BEARER=... ./bin/winch-tui.js --url http://127.0.0.1:38292
```

## Environment and flags

Configuration is environment/flags only, with no config file:

| Setting | Meaning |
|---|---|
| `WINCH_BEARER` | required daemon bearer (same value as the daemon); never accepted as a CLI flag |
| `WINCH_OPERATOR_AGENT` | optional agent label for `X-Winch-Operator-Agent` (default `operator`) |
| `--url <base>` | daemon base URL (default `http://127.0.0.1:38292`; no query, fragment or credentials) |
| `--help`, `--version` | print usage or version |

Each run generates a random session id sent as `X-Winch-Operator-Session`.
Missing token, unreachable daemon, `401`, `400 invalid_identity`, or
`503 operator_disabled` show a full-screen startup error with retry before the
console opens. Every request sends the daemon bearer plus exactly one
`X-Winch-Operator-Agent` and `X-Winch-Operator-Session`; see
[Identity headers](../../docs/operator-api.md#identity-headers).

## Views and keys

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

The console bootstraps its stream cursor from the snapshots, then reconnects
with exponential backoff (500 ms → 5 s), dedupes item rows by event id, and
refetches affected scopes with a 200 ms debounce on `invalidate` (all
snapshots on `reset`). There is no TUI polling timer.

## Operator API

Daemon setup, identity headers, route limits, action contracts, SSE framing
and audit rules live in [Operator API](../../docs/operator-api.md). Operator
actions append JSONL audit records to `operator-audit.jsonl` beside `WINCH_DB`
(or `WINCH_OPERATOR_AUDIT_LOG`).

## Runtime notes and limits

- OpenTUI `0.9.18` requires Bun or Node 26.4+; `scripts/build.mjs` uses the
  Bun Solid plugin to compile `src/` to `dist/cli.js`, and `bin/winch-tui.js`
  prefers Bun when present, otherwise Node 26.4+.
- The console talks only to an HTTP daemon: it does not open SQLite directly,
  author records, provide per-user login, or support remote/Tailscale access.
  To use it alongside stdio-based harnesses, run `winch serve --mcp http`
  against the same `WINCH_DB`.

## Test and build

```sh
npm test       # node --test pure tests, then bun test OpenTUI render tests
bun run build  # compiles src/ with @opentui/solid/bun-plugin to dist/
```

From the repo root, `npm test` runs the winch backend suite.

## Files

| file | holds |
|---|---|
| `bin/winch-tui.js` | CLI launcher: prefers Bun, otherwise Node 26.4+ |
| `scripts/build.mjs` | Bun Solid build to `dist/` |
| `src/cli.tsx` | Console entry point and startup flow |
| `src/args.ts` | Flags, URL normalization and env parsing |
| `src/startup.ts` | Startup checks and error/retry view |
| `src/api.ts` | Operator REST client and identity headers |
| `src/sse.ts`, `src/stream.ts` | SSE parser, reconnect and stream state |
| `src/eventsFeed.ts` | Item-event dedupe, ordering and buffering |
| `src/app.tsx` | Root app: tabs, detail layout, modal stack and actions |
| `src/views/` | Queues, Backlog, Dispatch, Activity and Events views |
| `src/nav/`, `src/ui/` | Tabs, footer, command palette and dialog primitives |
| `src/actions.ts`, `src/actions.tsx` | Action payload validation and forms (assign tags, capability verb) |
| `src/keymap.ts`, `src/navigation.ts`, `src/palette.ts` | Layered shortcuts, filters and command palette |
| `src/history.ts`, `src/fuzzy.ts`, `src/format.ts`, `src/toasts.ts`, `src/viewModel.ts` | Pure view-model helpers |
| `src/session.ts`, `src/theme.ts` | Per-run session id and color theme |

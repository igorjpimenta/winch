# @igorjpimenta/winch-tui

Operator console for a running winch HTTP daemon, built with OpenTUI + SolidJS.
It uses the daemon's bearer-gated `/operator/*` REST + SSE routes with the
daemon's `WINCH_BEARER`; it never reads SQLite directly. The local-only v1
console shares that bearer with `/mcp` and keeps the daemon's local Host/Origin
guard.

## Requirements

- Running winch daemon: `winch serve --mcp http` with `WINCH_BEARER` set.
- Bun `>=1.3.14` or Node `>=26.4` (OpenTUI `0.9.18`).

## Install and run

Published package:

```sh
npm install -g @igorjpimenta/winch-tui
WINCH_BEARER=... winch-tui --url http://127.0.0.1:38292
```

From this repo:

```sh
bun install
bun run build
WINCH_BEARER=... ./bin/winch-tui.js --url http://127.0.0.1:38292
```

Options: `--url <base>` (default `http://127.0.0.1:38292`), `--help`,
`--version`.
`WINCH_BEARER` is read only from the environment (never a flag) and must match
the daemon's value; `WINCH_OPERATOR_AGENT` optionally sets the agent label
(default `operator`).
Each run sends a random `X-Winch-Operator-Session` with the agent header.

## Views and keys

`1 Queues` (home) · `2 Backlog` · `3 Dispatch` · `4 Activity` · `5 Events`.
Lands on `Queues › HITL` when `hitlTotal > 0`, else `Queues › Ready`.

- Global: `Ctrl+P` command palette, `?` help, `q` quit, `Ctrl+C` cancel
  dialog/input (quit at root), `Ctrl+R` retry/reconnect.
- Navigation: `1`–`5`, `[`/`]` sub-tabs, `j`/`k`, `Tab`/`Enter` detail,
  `Alt+←`/`Alt+→` jump history, `/` filter, `s` status, `x` clear.
- Queues: `r` resolve HITL, `g` resume gate, `a` assign/unassign (tags),
  `c` run a capability verb (repo/plugin).
- Backlog: `h`/`l` fold, `e` epic filter, `t` terminal toggle.
- Dispatch: `w` test endpoint, `W` revoke with confirmation.
- Events: `p` pause/resume, `f` follow, `Enter` event detail.

Capability verbs are validated by the daemon against
`GET /operator/capabilities`; the dialog shows the loaded catalog, prefills
the selected item id, and submits JSON object args.
Full daemon API, identity, SSE, audit and action contracts:
[`docs/operator-tui.md`](../../docs/operator-tui.md).

## Test and build

```sh
npm test       # node --test pure tests, then bun test OpenTUI render tests
bun run build  # compiles src/ with @opentui/solid/bun-plugin to dist/
```

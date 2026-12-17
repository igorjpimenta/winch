# Harness adapters

Harness adapters live under `plugins/adapters/<name>/winch/` and run inside the
agent harness (OpenClaw extensions, OpenCode plugin config). They are not
loaded by winch's manifest and have no `@igorjpimenta/winch` dependency. They
stamp caller identity on winch MCP calls, receive dispatch wakes, start
sessions and report usage.

See [Plugins](../README.md) for the two-class overview and
[Server plugins](../server/README.md) for manifest-loaded plugins.
Contributor and agent invariants: [AGENTS.md](AGENTS.md).

| adapter | package | package README |
|---|---|---|
| `claude` | `@igorjpimenta/winch-claude` | [Claude Code adapter](claude/winch/README.md) |
| `openclaw` | `@igorjpimenta/winch-openclaw` | [OpenClaw adapter](openclaw/winch/README.md) |
| `opencode` | `@igorjpimenta/winch-opencode` | [OpenCode adapter](opencode/winch/README.md) |

Claude Desktop and LangGraph have no adapter package here; they connect as
generic MCP clients (see [Generic MCP clients](#generic-mcp-clients-no-adapter))
and stamp agent/session per call themselves.

## Identity contract

The winch server keys every claim to three dimensions
(`src/identity/index.js`), and only one of them is declared: the **harness**,
named at construction (`--harness` / `WINCH_HARNESS`). The **agent** and
**session** of each call arrive with the call itself — the calling harness's
companion plugin stamps them in its `before_tool_call` hook, the way lineage
attributes per-call cost to an agent and a session instead of a configured
default. Unstamped agent/session fail the call; nothing defaults, ever.

| dimension | construction                     | per-call source                          | who reads                                   |
| --------- | -------------------------------- | ---------------------------------------- | ------------------------------------------- |
| harness   | `WINCH_HARNESS` env (**required**, stdio) / `X-Winch-Harness` header (HTTP) | `_meta.winch.harness` if stamped (never overrides a matching declaration) | winch server: logs, `harness:agent:session` claim key |
| agent     | — (never declared)               | plugin: ctx `agentId`                    | winch server: claim attribution, per-agent caps |
| session   | — (never declared)               | plugin: ctx `sessionKey`/`runId`         | winch server: claim key |

**Anti-impersonation:** the openclaw plugin's `before_tool_call` hook runs
before MCP dispatch and returns a full replacement of `event.params` with
`_meta.winch` set **unconditionally** on every winch tool call — a model that
supplies its own `_meta.winch` has it overwritten before the request reaches
the server. On opencode the meta channel is unreachable (mechanics below), so
identity is the operator-set env on the MCP server entry — process-scoped
configuration the model cannot alter per call, so the same property holds by
construction.

## Usage reporting

All companions report LLM usage per turn to winch's `POST /usage` under the
same `harness:agent:session` key, so cost lands on the item the session is
bound to. openclaw sums `llm_output` attempt snapshots per run and flushes at
`agent_end` (the host leaves `usageState` off reply hooks on agent-command
runs — the wake path — so `reply_payload_sending` is only the inbound
fallback); this needs `plugins.entries.winch.hooks.allowConversationAccess=true`.
opencode reads finalized `session.step.ended` frames on the current host
(accumulated `cost` plus the last step's token snapshot; legacy hosts use
`message.updated`). claude reports finalized in-process
`turn.complete` events with a stable `turnRef`, and its headless wake runner
parses the `claude -p --output-format json` result (delta-tracking cumulative
resume cost). All post fire-and-forget with `WINCH_DISPATCH_URL` and
`WINCH_DISPATCH_TOKEN`; a failed post never affects the host turn, and the
server dedups on the turn id.

## claude

`@igorjpimenta/winch-claude` is the Claude Code companion. It runs in-process
mods on Claude Code ≥ 2.1.287 (no classic hook/settings patch) and ships the
plugin name `winch`, harness `claude`, and a bundled stdio winch MCP entry in
`plugins/adapters/claude/winch/.mcp.json` (`WINCH_HARNESS=${user_config.harness}`).

- **Identity**: the mod captures the main agent from `agent_type` / `--agent`
  (falling back to `WINCH_AGENT`) and the session from `session_id`, then
  overwrites the whole pair on every winch MCP call (`mcp__winch__*` or the
  bundled `mcp__plugin_winch_winch__*`). Subagents inherit the main agent and
  share the session; an unknown pair blanks and the server refuses; a failing
  guard denies the call.
- **Sidecar and wakes**: `SessionStart` runs `lib/ensure-sidecar.js`, which
  starts one detached lockfile-guarded sidecar per store
  (`~/.winch/claude-sidecar.lock`, guarded by PID and live command). The
  sidecar owns `POST /wake`, dispatch register/recover, the headless wake
  runner, settle-on-exit, startup and periodic orphan reaping
  (`WINCH_CLAUDE_WAKE_SWEEP_MS`) and `winch hitl sweep`. Wakes run
  `claude -p --output-format json --permission-mode auto --permission-prompts
  host --permission-prompt-tool mcp__winch__permission_prompt --mcp-config …`
  and resume the original transcript by default; only explicit
  missing-session/invalid-resume signals start a fresh child, whose
  `SessionStart` posts `POST /dispatch/rebind` before any winch MCP call.
- **HITL**: unresolved wake tool permissions and `AskUserQuestion` polls go
  through the bundled `permission_prompt` tool. Ownership (`backlog_claim` or
  `backlog_accept_wake`) is required before any pending row; pre-claim
  unresolved prompts deny immediately. Waits are indefinite while the waiter
  heartbeats; `winch permission list|allow|deny <id> [--note] [--interrupt]`
  and `winch hitl answer <id> --answers-json JSON [--response TEXT]` decide
  them (`winch hitl` prints `{hitl, permissions, polls}`). Decisions survive a
  dead waiter as one-shot carry-over scoped to item + agent + tool + canonical
  input, with `reused_from`.
- **Config**: `userConfig` (`harness`, `consumer_id`, `executor_id`,
  `dispatch_url`, `sidecar_port`) with environment overrides taking
  precedence; dispatch arms only with an executor id and
  `WINCH_WEBHOOK_BEARER`. Setup and env table:
  [claude/winch/README.md](claude/winch/README.md).

Install from this repo's marketplace:

```sh
claude plugin marketplace add igorjpimenta/winch
claude plugin install winch@winch --config executor_id=<unique-id>
```

## openclaw

**HITL**: wake children (`WINCH_WAKE_ITEM_ID` / `WINCH_WAKE_SESSION_ID`) can
gate tools named in `hitlTools` (exact names or `*` globs, default `[]`)
through the dispatch server's HTTP HITL bridge (`POST /hitl/open`,
`/hitl/wait`, `/hitl/cancel`). The gate runs in `before_tool_call`; allow
passes through, deny blocks with `{block: true, blockReason}`. Waits are
bounded by `hitlTimeoutMs` (clamp 1s–2147000000ms, OpenClaw's timer ceiling);
timeout, host abort or bridge failure cancels the pending row and blocks the
call (fail closed). OpenClaw's `hooks.timeoutMs` policy overrides it and caps
at 600000ms. Winch tools and `ask_user` are never gated; OpenClaw exposes no hook
for native `ask_user` or host approvals, so those stay host-local. Set
`WINCH_HITL_ENABLED=0` or `hitlEnabled: false` to disable the gate. Operators
decide rows with `winch permission list|allow|deny`.

Setup verified against the existing extension wiring: every loaded extension
id is listed in `openclaw.json` → `plugins.allow` (e.g. `browser-lease`), and
extensions are discovered from `~/.openclaw/extensions/<id>/` — openclaw.json
carries no explicit extensions path; the browser-lease extension lives at
`~/.openclaw/extensions/browser-lease/` with its own `openclaw.plugin.json`.

1. Install the plugin package (its own release line, and it pulls
   `@igorjpimenta/winch` as a dependency): `openclaw plugins install
   @igorjpimenta/winch-openclaw`. From a checkout instead: copy or symlink
   `plugins/adapters/openclaw/winch/` into `~/.openclaw/extensions/winch/`.
   Set `dispatchPublicBaseUrl` (e.g. `http://127.0.0.1:18789`) if the gateway
   port isn't detectable, and `winchHarness` if the winch MCP entry uses a
   harness other than `openclaw`. Generate a bearer with
   `winch webhook bearer`; set `WINCH_WEBHOOK_BEARER` and a unique
   `WINCH_EXECUTOR_ID` in the gateway/plugin environment; `WINCH_CONSUMER_ID`
   defaults to `harness:hostname` and names the single wake route. The adapter
   fails closed if the executor or bearer is missing, then registers on boot.
2. In `~/.openclaw/openclaw.json`, add the MCP server (mirrors the `gbrain`
   entry) and the plugin id (mirrors the `browser-lease` line in
   `plugins.allow`):

```json
"mcp": {
  "servers": {
    "winch": {
      "command": "winch",
      "args": ["serve", "--mcp", "stdio"],
      "env": { "WINCH_HARNESS": "openclaw" }
    }
  }
},
"plugins": {
  "allow": [ "...existing entries...", "winch" ]
}
```

Calls arrive as `mcp__winch__backlog_claim` etc.; the hook filters on the
`winch` substring and stamps meta from `ctx.sessionKey` → `ctx.sessionId` →
`ctx.runId` (mirroring the HookContext the host guarantees for bundled MCP
calls since v2026.5.16-beta.7; oldest compatible stable is v2026.5.18,
declared in `package.json` as `openclaw.install.minHostVersion`, enforced by
install and registry loading). No resolvable session or agent → the hook
returns `undefined`; the call reaches the server unstamped and is refused
(there is no env fallback).

## Assignment dispatch (wake on routing)

An assigned task is inert until someone starts the assignee's session, and a
worker must never receive a hand-written brief: the record is the spec.

The winch server routes and the plugin receives. On boot the plugin registers
`POST /api/winch/dispatch` and reconciles once; every
`dispatchReconcileMs` (default 30s) it calls `POST /dispatch/recover` and
resumes assigned `in_progress` work. A wake carries the opaque item id, or a
`resume` wake carries the task id, `attemptId`, `leaseEpoch`, and owner; the
row's `kind` says whether to claim, break down, or review. The session is
started through the gateway's own CLI entry (`agent --session-key agent:<agent>:winch:<id>`),
because the host only lets bundled plugins schedule turns in-process. Resume
wakes reuse the stored native session key; only an explicit invalid-session
signal starts a fresh key, rebound to the same winch session through
`POST /dispatch/rebind` before the child starts.

A wake names the capabilities that apply (`repo`, `workspace`), never their
data. When the list includes `repo` or `workspace`, the adapter reads
`GET /capabilities/{repo,workspace}?item=…` with `WINCH_DISPATCH_TOKEN` before
starting the turn: an existing worktree wins, then the returned workspace, so a
task's checkout is the directory winch created for it. A task bound to a repo
without a worktree still starts in its workspace and the prompt says so.
Claude and OpenCode pass the resolved path as the child's cwd; OpenClaw takes a
turn's cwd from the session entry rather than the spawned process, so it
creates the wake session with that cwd before the turn starts on it. A failed
read, or the capability turned off, leaves the session where it would have
started without it; the wake still runs.

Routing, one row per decision:

- `task.created` / `task.assigned` / `task.released` / `task.restored` / `gate.resolved` → the assignee (never the planner itself)
- `story.created` / `story.assigned` → the story owner, to append its tasks
- `task.appended` → the epic's creator, to route the new work
- a close (`done`/`cancelled`) → every assigned task the envelope reports as
  `unblocked`, so dependents start without a scheduler
- `epic.completed` → the epic's creator, to review the delivery

Two more rows matter to the dispatcher:

- `story.assigned` — a story handed to one agent to break down. Wake that
  agent with the story id; it reads the story and appends tasks, which then
  arrive as `task.appended` rows for the planner to route.
- `task.appended` — work recorded after the plan (`backlog_append`) lands
  unassigned. Wake the planner so it routes the task; a dispatcher can wait a
  few seconds first and skip it if the appending turn already assigned.
- `story.completed` — written when a story's last task closes; usually just
  bookkeeping for dashboards.
- `epic.completed` — one row per close cycle, written when the epic's last
  story closes (each story closes when its last task does). Wake
  `epics.created_by` with the epic id; the planner calls `backlog_get`,
  reviews the delivered results and artifacts, and either appends follow-up
  tasks (which reopens the epic) or reports it done. Act on each marker once,
  not on every replay.

Dispatch is delivered by HTTP, not polled. `202` means the receiver accepted
the request. Each attempt is delivered to its owner only, as
`execution: "active"`, with its own delivery row and per-attempt audit row. The
other consumers of the harness are not contacted. If the owner's route dies or
its lease expires, the dispatcher hands the attempt to another consumer and
bumps `leaseEpoch`.

Planner wakes (`story`, `append`, `review`) require `backlog_accept_wake` with
the payload's `admissionId`, `attemptNo`, and `leaseEpoch` before doing work.
Tasks use `backlog_claim`; the claim records `consumerId`, `ownerInstance`, and
`leaseEpoch`, and `backlog_update`/`backlog_done`/`backlog_block` reject a
missing or stale epoch. An unaccepted planner wake requeues at the offer TTL.

The admission queue holds an offer until it is claimed, closes, or expires;
failed deliveries and expired offers requeue with backoff. Story/append/review
wakes are one-shot only after `backlog_accept_wake`; an unaccepted offer
requeues. Tasks still use `backlog_claim` as the work-level guard; the accepted
execution lease is the guard for wakes with no claim.

## Restart recovery

The core query is `POST /dispatch/recover`; it returns assigned `in_progress`
work with `attemptId`, `leaseEpoch`, `ownerInstance`, `sessionId`, `sessionKey`
and lease expiry. The winning claim records its consumer on the work attempt,
so only that consumer gets the resume; a claim that never named a consumer is
not fanned out to any of them.
The plugin dedupes by task id and resumes the same attempt and native session
using the returned `externalSessionId`; only an explicit missing-session /
invalid-resume signal starts a fresh session, remapped to the same winch
session through the alias table and `POST /dispatch/rebind`. Its first action
is `backlog_update` with the returned `attemptId` and `leaseEpoch`; a stale
attempt or epoch gets `stale_claim`, and only an expired lease returns the item
to `ready` for a normal wake and claim.

## opencode

**HITL**: wake children (`WINCH_WAKE_ITEM_ID` / `WINCH_WAKE_SESSION_ID`) bridge
OpenCode's permission `evaluate` hook (and legacy `permission.ask`) and
question forms into winch HITL rows. `effect: "ask"` permissions open winch
permission rows and map allow/deny back to `event.effect`; `metadata.kind ===
"question"` forms become winch polls and answers are delivered via
`ctx.session.form.reply` (deny/cancel calls `form.cancel`). Pending forms are
also caught up from `ctx.session.form.list` at attach. The `question` action's
own permission check and winch tool actions are allowed so the form bridge owns
that decision and a winch tool is never gated by winch itself. Waits are
bounded by `hitlTimeoutMs` (or `WINCH_HITL_TIMEOUT_MS`, clamp 1s–2147000000ms);
timeout, host abort or dispose cancels the pending row and denies the call
(fail closed). Permissions reuse the event's stable tool-use id. Interactive
sessions (no wake env) keep OpenCode's native prompts. Operators decide with
`winch permission list|allow|deny` and `winch hitl answer <id>`.

opencode's `tool.execute.before` hook can mutate the outgoing call's `args`
but cannot reach request `_meta` (its MCP path sends only name + arguments).
winch therefore declares `winch_agent` / `winch_session` as optional schema
slots (`src/mcp/stdio.js`) and reads them as a whole pair (`src/identity/index.js`); the
companion stamps them unconditionally, so a model-supplied pair never
survives.

`@igorjpimenta/winch-opencode` is that companion, and it is dual-entry:
legacy opencode calls `server()` (object hooks); the current host calls
`setup()` — which learns
the session's agent from `ctx.session.hook("context")` and stamps in
`ctx.tool.hook("execute.before")`. No SDK dependency: a plain
`{ id, setup, server }` export satisfies both loaders.

### Auto-wake dispatch (opencode)

The opencode companion ships its own dispatch receiver
(`plugins/adapters/opencode/winch/dispatch.js`). It starts with the plugin
(`setup()` / `server()`), not lazily on the first session event, opens a loopback listener, registers
with `WINCH_CONSUMER_ID` (default `harness:hostname`),
`WINCH_EXECUTOR_ID` as the instance id, and `WINCH_WEBHOOK_BEARER`, and calls
`POST /dispatch/recover` on startup and on its reconcile interval. The wake
payload's `kind` selects the listener action; many consumers may share one
harness, each with its own route. The first registration sends `fresh: true`;
later heartbeats send `fresh: false` and preserve failure/disabled state. A
second live instance for the same consumer gets `409` until the current lease
expires. Set `WINCH_DISPATCH_TOKEN` to authenticate management calls. Missing
identity or bearer disables the receiver.

A wake carries the opaque item id; the plugin starts a claimable `opencode run`
session after local dedupe by `admissionId + attemptNo`, and only when
`execution` is `"active"`. Resume wakes carry the task id, `attemptId`,
`leaseEpoch`, and owner, so the prompt fences the session with
`backlog_update` and `backlog_done` and never re-claims an `in_progress` item.
`202` is delivery; the task claim or planner acceptance picks the winner.

The plugin config mirrors OpenClaw: `dispatchEnabled`, `winchHarness`,
`winchConsumerId`, `winchExecutorId`, `dispatchReconcileMs`, a port for the
loopback listener, `hitlEnabled`, `hitlTimeoutMs`, `wakeStateDir` and
`wakeSweepMs`.
`dispatchUrl` and the state path are gone; use `WINCH_DISPATCH_URL` and
`WINCH_WEBHOOK_BEARER` instead. Legacy OpenCode reads only the environment;
the current host reads `ctx.options` first.

### Local (stdio) — the strong shape

```jsonc
{
  "mcp": {
    "winch": {
      "type": "local",
      "command": ["winch", "serve", "--mcp", "stdio"],
      "environment": { "WINCH_HARNESS": "opencode" }
    }
  },
  "plugin": ["@igorjpimenta/winch-opencode"]
}
```

Stdio keeps the channel sound by construction: the spawner is the sole peer,
so nobody but the adapter can write the identity args.

### Remote (HTTP) — loopback with a bearer

A persistent server (`winch serve --mcp http --port 38292`) avoids per-call
spawns. Read the bearer from a `0600` file, not from the environment:

```jsonc
{
  "mcp": {
    "winch": {
      "type": "remote",
      "url": "http://127.0.0.1:38292/mcp",
      "headers": {
        "Authorization": "Bearer {file:~/.secrets/winch-bearer}",
        "X-Winch-Harness": "opencode"
      },
      "enabled": true
    }
  }
}
```

- `{env:NAME}` resolves from the process environment only, an unset variable
  becomes an **empty string**, and opencode does not load `.env` — so an
  `{env:…}` header that nobody exported makes every run hang on MCP connect
  with no error. `{file:…}` has no such failure mode; write the value with
  no trailing newline and `chmod 600`.
- Trust note: over HTTP, anyone holding the bearer can call the server and
  stamp any identity the schema accepts. Keep the listener on loopback and
  treat the bearer as the trust boundary; use stdio where that matters.

### Hot reload

Pin `"codemode": false` on the server entry when you want winch tools on the
model's native tool list (the shape the adapter's hooks are verified against).
Hot config reload reconciles MCP at the next step boundary, so adding this
entry does not require restarting a running session. That claim is checked by
`scripts/e2e-opencode.mjs --reload`, which starts a session without the entry,
adds it, and calls a winch tool on the next turn.

The hook learns the agent from `chat.message` / `chat.params` (legacy) or
the `context` hook (current) per session, and falls back to `WINCH_AGENT`. Agent and
session are stamped on every winch call, so claims are attributed to the real
caller instead of being refused.

## Remote servers: URL + credentials

Winch itself authenticates nothing on stdio — it trusts the OS user, and that
is the whole auth model in-process. A hosted winch (`winch serve --mcp http`,
or any stdio→network bridge you run in front of a stdio server) authenticates
at the transport: reverse proxy, tailnet identity, or the bearer check in
front of (or built into) the HTTP daemon. Keep credentials and
identity apart in your head: a token proves *which deployment* may call; the
declared harness/agent/session says *whose work* this is.

| client | local (stdio) | remote (URL) | credentials live in |
| --- | --- | --- | --- |
| openclaw | `mcp.servers.winch = {command, args, env}` | same object plus `url`, `transport: "sse" \| "streamable-http"`, `headers` | the `headers` map, e.g. `Authorization` |
| opencode | `"type": "local", command, environment` | `"type": "remote", url, headers` | the `headers` map |
| langgraph | stdio entry in `mcpServers` | SSE/HTTP transport entry per its adapter | the adapter's header/auth config |
| claude | bundled `.mcp.json` in the adapter, `WINCH_HARNESS=${user_config.harness}` | `claude mcp add --transport http <name> <url> -H "Authorization: Bearer …"` | the `-H` flags, stored in its config |

`langgraph` has no adapter package in this repository; use the generic client
setup below.

## Generic MCP clients (no adapter)

Claude Desktop and LangGraph are generic MCP clients here, not adapters.
There is no adapter package, hook, wake receiver or usage reporter for Claude
Desktop: declare the harness and stamp agent/session per call yourself.

```
WINCH_HARNESS=generic winch serve --mcp stdio
```

### langgraph

A LangGraph deployment is one more declared consumer; declare the graph's
identity as the floor the server keys everything to:

A LangGraph deployment declares the one thing it can — its own harness —
and stamps agent/session per call from its own wiring (thread id and node
name make natural values):

```json
{
  "mcpServers": {
    "winch": {
      "command": "winch",
      "args": ["serve", "--mcp", "stdio"],
      "env": { "WINCH_HARNESS": "langgraph" }
    }
  }
}
```

Env works identically (`WINCH_HARNESS=langgraph`). Without per-call stamps
the calls fail loudly — which is the correct signal that the graph side of
the identity contract is not wired yet.

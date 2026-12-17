# @igorjpimenta/winch-claude

Winch companion for Claude Code: whole-pair identity stamping, per-turn usage
reporting, a detached lockfile sidecar for dispatch wakes, headless wake
resume with fresh-fallback alias remap, and HITL gating for unresolved tool
permissions and `AskUserQuestion` polls.

Requires Claude Code ≥ 2.1.287 (in-process mods) and a separate winch server
(`npm i -g @igorjpimenta/winch`).

## Install

From this repo's marketplace:

```sh
claude plugin marketplace add igorjpimenta/winch
claude plugin install winch@winch \
  --config executor_id=<unique-id> \
  --config dispatch_url=http://127.0.0.1:38293
```

The plugin bundles the stdio winch MCP server with `WINCH_HARNESS=claude` and
`permission_prompt` (named `mcp__plugin_winch_winch__*` inside Claude Code),
so tool permissions and `AskUserQuestion` polls route through winch HITL.

## Configuration

Plugin `userConfig` values, with environment-variable overrides taking
precedence over plugin config, which takes precedence over defaults:

| userConfig | env override | default | meaning |
|---|---|---|---|
| `harness` | `WINCH_HARNESS` | `claude` | identity and dispatch harness name |
| `consumer_id` | `WINCH_CONSUMER_ID` | `<harness>:<hostname>` | stable dispatch consumer id |
| `executor_id` | `WINCH_EXECUTOR_ID` | — | unique sidecar executor id; dispatch stays disarmed without one |
| `dispatch_url` | `WINCH_DISPATCH_URL` | `http://127.0.0.1:38293` | winch dispatch server base URL |
| `sidecar_port` | `WINCH_CLAUDE_SIDECAR_PORT` | `0` | loopback wake receiver port (`0` = ephemeral) |

Additional environment:

| variable | meaning |
|---|---|
| `WINCH_AGENT` | agent fallback when the session has no `agent_type` / `--agent` |
| `WINCH_WEBHOOK_BEARER` | receiver bearer for `POST /wake` and dispatch registration |
| `WINCH_DISPATCH_TOKEN` | management bearer for register/recover/notify/rebind/usage |
| `WINCH_CLAUDE_STATE_DIR` | sidecar lock, wake records and cost ledger dir (default `~/.winch`) |
| `WINCH_CLAUDE_BIN` | Claude CLI binary for headless wakes (default `claude`) |
| `WINCH_BIN` | winch CLI binary for the MCP server and `hitl sweep` (default `winch`) |
| `WINCH_DISPATCH_ENABLED` | `0` disables sidecar start and wake registration |
| `WINCH_CLAUDE_SWEEP_MS` | stale-waiter sweep interval (default `30000`) |
| `WINCH_CLAUDE_WAKE_SWEEP_MS` | orphan wake sweep interval (default `60000`; `0` disables the timer) |
| `WINCH_DISPATCH_RECONCILE_MS` | dispatch register/recover reconcile interval (default `30000`) |

The sidecar starts only when dispatch is enabled, `executor_id` is set, and
`WINCH_WEBHOOK_BEARER` is present. `ensure-sidecar` still resolves and returns
the consumer/executor config when it does not start.

## Identity

In-process mods capture the main agent from `agent_type` / `--agent`
(falling back to `WINCH_AGENT`) and the session from `session_id`. Every winch
MCP call (`mcp__winch__*` or the bundled `mcp__plugin_winch_winch__*` form)
gets the whole agent+session pair overwritten unconditionally, so a
model-supplied identity never survives. Subagents inherit the main agent and
share the same session id. An unknown agent/session blanks the slot and the
server refuses the call; an identity guard failure denies the tool call.

## Dispatch sidecar and wakes

`SessionStart` runs `lib/ensure-sidecar.js`, which starts one detached
lockfile-guarded sidecar per store (`~/.winch/claude-sidecar.lock`, guarded by
PID and live process command) and reuses a live one. The sidecar owns:

- the loopback `POST /wake` receiver (bearer auth, `ping`, `standby`,
  duplicate `admissionId + attemptNo` dedupe);
- `POST /dispatch/register` (`fresh: true` once, then `fresh: false`) and
  `POST /dispatch/recover` reconciliation;
- the headless wake runner, settle-on-exit (`POST /dispatch/notify`), startup
  and periodic orphan wake reaping (`WINCH_CLAUDE_WAKE_SWEEP_MS`), and periodic
  `winch hitl sweep`.

Wakes that name `repo`/`workspace` capabilities are resolved before the child
starts: the existing worktree is preferred, otherwise the workspace, and a
bound task without a worktree starts in the workspace with a note in the
prompt. A failed capability read never drops the wake.

The wake runner spawns:

```
claude -p --output-format json \
  --permission-mode auto --permission-prompts host \
  --permission-prompt-tool mcp__winch__permission_prompt \
  --mcp-config <winch MCP json> [--resume <externalSessionId>] <prompt>
```

It resumes the original transcript by default. Only Claude's explicit
missing-session / invalid-resume signals trigger a fresh child; a generic
non-zero exit does not. Before the fresh child can call winch, `SessionStart`
posts `POST /dispatch/rebind` to move the current alias to the new Claude
session id under the same winch session. Headless JSON result usage is posted
to `/usage`; cumulative resumed cost is delta-tracked in
`~/.winch/claude-wake-usage.json`.

## HITL permissions and agent polls

Unresolved wake tool permissions and `AskUserQuestion` calls go through the
bundled `permission_prompt` MCP tool. Ownership must exist first (`backlog_claim`
for a task wake, or `backlog_accept_wake` for a planner wake); a pre-claim
unresolved prompt is denied immediately and creates no pending request.
While a waiter is alive the request stays pending without a timeout, the
waiter heartbeats the attempt/item/lease, and the same child resumes on allow,
deny or answer.

Operator CLI:

```sh
winch hitl
winch permission list
winch permission allow <id>
winch permission deny <id> [--note "reason"] [--interrupt]
winch hitl answer <id> --answers-json '{"Question":"Option"}' [--response "text"]
```

`winch hitl` prints `{ hitl, permissions, polls }`. `winch permission allow`
returns the exact original input; `deny` returns the optional message and
`interrupt: false` unless `--interrupt` is passed. `winch hitl answer` accepts
poll ids only (permission ids are rejected), validates answer keys against
question texts and labels where options are provided, and returns
`allow` with `updatedInput: { questions, answers, response? }`.

A pending request whose waiter exited stays decidable; a later equal request
takes over the pending row. A decision made after waiter loss is consumed once
by the next equal request scoped to item + agent + tool name + canonical input
JSON, recording `reused_from` (one-shot carry-over, no standing allow/answer).

## Usage

Interactive: the mod reports finalized `turn.complete` events to `POST /usage`
with the stamped `claude:agent:session` key and a stable `turnRef` for dedupe;
only sessions that have made an item-touching winch call report. Wakes: the
headless runner parses the JSON result (tokens and cumulative cost delta).

## Releases

Ships on its own line: `winch-claude-<semver>` tags publish
`@igorjpimenta/winch-claude` (stable → `latest`, prerelease → `beta`). Bump
`plugins/adapters/claude/winch/package.json` on each release; there is no npm dependency
on the core server.

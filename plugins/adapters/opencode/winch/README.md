# @igorjpimenta/winch-opencode

OpenCode companion for [winch](https://github.com/igorjpimenta/winch). Five jobs:

1. **Identity** — stamps `winch_agent` / `winch_session` (plus consumer and
   instance) onto every winch tool call, overwriting unconditionally so
   model-supplied identity never survives.
2. **Wake receiver** — lazily starts a loopback listener on
   `POST /wake`, verifies the executor bearer, deduplicates by
   `admissionId + attemptNo`, and starts an `opencode run` turn in the task's
   worktree or workspace.
3. **Self-registration and recovery** — registers one wake URL per
   `WINCH_CONSUMER_ID`, reconciles assigned `in_progress` work through
   `POST /dispatch/recover`, fences resumes with `attemptId` / `leaseEpoch`,
   and reaps orphaned wake children.
4. **Usage reporting** — reports per-turn LLM usage to winch's `POST /usage`
   under the session's `harness:agent:session` key so cost lands on the bound
   item.
5. **CLI tool tracking** — `execute.before` / legacy `tool.execute.before`
   detects `gh` invocations in shell tool args and reports them fire-and-forget
   to winch's `POST /tool-use` under the same `harness:agent:session` key,
   including unbound sessions.

## Install

The package is a plain `{ id, setup, server }` export with no SDK dependency and
no dependency on `@igorjpimenta/winch`. It supports both OpenCode hosts:

- current host: `setup(ctx)` registers domain hooks through
  `ctx.session.hook("context")`, `ctx.tool.hook("execute.before")` and
  `ctx.event.subscribe`;
- legacy host: `server()` returns the object hooks (`chat.message`,
  `chat.params`, `tool.execute.before`, `event`).

Local stdio configuration:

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

Remote HTTP configuration and its credential notes live in
[Harness adapters](../../README.md#remote-http--loopback-with-a-bearer).

The current host learns the session agent from the `context` hook; legacy hosts
learn it from `chat.message` / `chat.params`. When no agent is known the hook
blanks the agent slot, and the server refuses the call. `WINCH_AGENT` is the
fallback when configured.

## Dispatch and recovery

Dispatch starts lazily on the first session context/message event unless
disabled. It needs `WINCH_EXECUTOR_ID` and `WINCH_WEBHOOK_BEARER`; missing
either logs a warning and leaves the receiver disabled (identity stamping still
works). The listener binds `127.0.0.1` on an ephemeral port and registers its
`/wake` URL with winch.

Wakes carry the opaque item id, a planner wake carries the admission fields
that require `backlog_accept_wake`, and a `poll` wake carries the approval
carrier id with a prompt to read and answer it through `backlog_poll_get` /
`backlog_poll_answer` (owner approve/deny/escalate + optional confidence, or mirror the human verdict).
The adapter spawns
`opencode run --agent <agent> <message>` detached with
`WINCH_DISPATCH_ENABLED=0`, so the wake child does not start a second listener
and fan out more wakes. A wake child is deduplicated in flight and its exit
posts a settle notice to `/dispatch/notify`. Resume wakes prompt for
`backlog_update` with the attempt fence and never re-claim an `in_progress`
item.

Before starting a wake turn, the adapter reads the `repo` and `workspace`
capability reads. It runs in the worktree when one exists, otherwise in the
workspace; if a task is bound to a repo without a worktree, the wake starts in
the workspace with a note saying so. A missed capability read never drops the
wake.

Wake children record their owner and child pids under
`~/.opencode/state/winch-wakes/`. A startup and periodic sweep kills only
children whose owner process is gone and whose command still matches that
wake; live-owner children are left alone.

## Usage reporting

The current host subscribes to `session.step.ended`; legacy hosts read final
assistant `message.updated` frames. Reporting is armed only after a winch call
carrying an item id has run in that session, is deduplicated per assistant
message id, and posts fire-and-forget with `WINCH_DISPATCH_URL` and
`WINCH_DISPATCH_TOKEN`. A failed post never affects the turn.

## Configuration

Current-host `ctx.options` keys (`WINCH_*` environment fallbacks are also read;
legacy hosts read only the environment):

| key | env | default | meaning |
|---|---|---|---|
| `dispatchEnabled` | `WINCH_DISPATCH_ENABLED=0` disables | `true` | start the wake listener and reconciler |
| `winchHarness` | `WINCH_HARNESS` | `opencode` | harness name for identity, registration and usage |
| `winchConsumerId` | `WINCH_CONSUMER_ID` | `harness:hostname` | stable consumer / webhook identity |
| `winchExecutorId` | `WINCH_EXECUTOR_ID` | — | unique instance id; required for dispatch |
| `dispatchReconcileMs` | `WINCH_DISPATCH_RECONCILE_MS` | `30000` | recovery interval |
| `dispatchPort` | `WINCH_DISPATCH_PORT` | `0` | loopback listener port |
| `wakeStateDir` | — | `~/.opencode/state/winch-wakes` | orphan wake record directory |
| `wakeSweepMs` | — | `60000` | orphan wake sweep interval |

Environment also carries `WINCH_WEBHOOK_BEARER` (dispatch receiver bearer),
`WINCH_DISPATCH_URL` (default `http://127.0.0.1:38293`), `WINCH_DISPATCH_TOKEN`
(management and usage bearer), `WINCH_AGENT` (agent fallback), and
`OPENCODE_BIN` (binary used for wake turns, default `opencode`).

## Releases

Ships on its own line, independent of the core server:
`winch-opencode-<semver>` tags publish `@igorjpimenta/winch-opencode`
(stable → `latest`, prerelease → `beta`). Bump this package's `version` on each
release; there is no npm dependency on the core server.

# Harness adapters

Harness adapters live under `plugins/adapters/<name>/winch/`, run inside the
agent harness and are installed by the harness (OpenClaw extensions, OpenCode
plugin config). They are not loaded by winch's manifest and must not depend on
`@igorjpimenta/winch`. The contract and setup live in
[README.md](README.md).

## Layout

| path | holds |
|---|---|
| `plugins/adapters/<name>/winch/index.js` | host export: OpenClaw plugin, or OpenCode `{ id, setup, server }` |
| `plugins/adapters/<name>/winch/identity.js` (OpenCode) | unconditional identity stamping for the args channel |
| `plugins/adapters/<name>/winch/meta.js` (OpenClaw) | `_meta.winch` stamping and tool predicate |
| `plugins/adapters/<name>/winch/hooks.js` (OpenCode) | legacy object hooks |
| `plugins/adapters/<name>/winch/dispatch.js` | loopback wake receiver, registration, recovery, session cwd |
| `plugins/adapters/<name>/winch/usage.js` | per-turn usage extraction and `POST /usage` |
| `plugins/adapters/<name>/winch/tool-use.js` | canonical copy of `plugins/adapters/shared/tool-use.js`: `gh` shell-invocation detection and `POST /tool-use` |
| `plugins/adapters/shared/tool-use.js` | canonical adapter tool-use module; every adapter package ships an identical copy |
| `plugins/adapters/<name>/winch/wake.js` (OpenClaw) | wake payload shaping |
| `plugins/adapters/<name>/winch/openclaw.plugin.json` (OpenClaw) | host manifest with startup activation |
| `plugins/adapters/<name>/winch/README.md` | package install, config, env and behavior |
| `test/unit/plugins/adapters/<name>/winch/` | mirrored unit tests |

## Invariants

- **Identity is stamped unconditionally on every winch tool call.** OpenClaw
  replaces `event.params._meta.winch` wholesale; OpenCode overwrites the
  `winch_agent` / `winch_session` (plus consumer and instance) args because the
  current MCP path cannot carry `_meta`. A model-supplied identity must never
  survive. When the agent is unknown, blank the slot: the server refuses an
  unstamped call rather than trusting a default. `WINCH_AGENT` is a fallback,
  never a reason to preserve model input.
- **Harness declaration stays at the connection.** The adapter does not invent
  a harness: `WINCH_HARNESS` (or `winchHarness` config) names it, defaulting to
  the adapter's own name only where documented.
- **Wake delivery is guarded by the server.** The receiver authenticates
  `WINCH_WEBHOOK_BEARER`, registers a consumer/executor route, deduplicates in
  flight, treats `202` as acceptance, and lets the task claim or
  `backlog_accept_wake` pick the winner. Resume wakes carry `attemptId` and
  `leaseEpoch` and never re-claim an `in_progress` task.
- **A wake child must not start a nested receiver.** Spawned turns run
  detached with dispatch disabled in the child environment; the child reports
  its exit so the settle notification can free the wake window. Orphan reaping
  only kills children whose owner process is gone and whose command matches the
  recorded wake; live-owner children are never touched.
- **Capability reads on a wake are best effort.** Read `repo` and `workspace`
  before starting a session; prefer the worktree when it exists, otherwise the
  workspace, and say why in the wake prompt. A missed read must not drop a
  wake.
- **Usage posting never fails a host turn.** Report only final assistant
  turns, only for sessions that made a winch call carrying an item id,
  deduplicate per message/turn id, and post fire-and-forget with
  `WINCH_DISPATCH_URL` / `WINCH_DISPATCH_TOKEN`.
- **Every adapter tracks `gh` shell invocations.** Each adapter must copy
  `plugins/adapters/shared/tool-use.js` unchanged into its package, include
  `tool-use.js` in `package.json` `files`, and call `reportGhInvocation` from
  its pre-tool hook for every tool call (winch and non-winch). Reports carry
  the same `harness:agent:session` key and post fire-and-forget to
  `POST /tool-use` with `WINCH_DISPATCH_URL` / `WINCH_DISPATCH_TOKEN`; a failed
  report never affects the host turn. `test/unit/plugins/adapters/shared/tool-use.test.js`
  enumerates adapter directories and fails when a new adapter omits the module
  or hook wiring.
- **Only shipped adapter packages belong under `plugins/adapters/`.** Claude
  Code, Claude Desktop and LangGraph have no adapter package here; document
  them as generic MCP clients with manual identity stamps instead of implying
  native hook or dispatch support.
- **The package tarball is a whitelist.** `package.json` `files` must include
  every local module the entry imports, `README.md`, and the host manifest
  where required. The package has no core server dependency and publishes on
  its own `winch-<name>-<calver>` line.

## Adding or changing one

1. Keep the package at `plugins/adapters/<name>/winch/` with its own CalVer
   version, README, host metadata and exact package files list. Copy
   `plugins/adapters/shared/tool-use.js` unchanged to `winch/tool-use.js`,
   add it to `files`, and wire `reportGhInvocation` into the adapter's
   pre-tool hook.
2. Update the adapter's README with install, local/remote config, environment
   and config keys, behavior, and release line.
3. Add or move mirrored tests under
   `test/unit/plugins/adapters/<name>/winch/` and keep the fixture prefix.
4. Update the adapter table in [README.md](README.md), the release table in
   [docs/releases.md](../../docs/releases.md), and the matching publish job's
   `working-directory` in `.github/workflows/publish.yml`.

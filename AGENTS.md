# Winch agent guide

Winch is a harness-neutral, pull-based delivery backlog served over MCP: epics,
stories and tasks with dependencies, leases, gates and webhook wakes, backed by
a local SQLite store. `README.md` is the user-facing overview and
`CONTRIBUTING.md` is the contributor workflow.

## Guides

| area | guide |
|---|---|
| deterministic tests | [test/AGENTS.md](test/AGENTS.md) |
| plugins overview | [plugins/AGENTS.md](plugins/AGENTS.md) |
| harness adapters | [plugins/adapters/AGENTS.md](plugins/adapters/AGENTS.md) |
| server plugins | [plugins/server/AGENTS.md](plugins/server/AGENTS.md) |
| capability layers | [src/capabilities/AGENTS.md](src/capabilities/AGENTS.md) |
| capability contract | [src/capabilities/README.md](src/capabilities/README.md) |
| schema migrations | [.migrations/AGENTS.md](.migrations/AGENTS.md) |

Topic docs live under [docs/](docs/): configuration, lifecycle, webhooks, Docker
and releases; the capability contract lives beside its code.

## Layout

| path | holds |
|---|---|
| `bin/winch.js` | CLI entry point |
| `src/mcp/` | MCP stdio/HTTP servers and tool schemas |
| `src/store/` | SQLite schema, migrations ledger and store modules |
| `src/tools/` | MCP tool handlers |
| `src/dispatch/` | webhook dispatch server and queue pump |
| `src/capabilities/` | capability registry and layers (`repo`, `workspace`) |
| `src/plugins/` | server-plugin loader and CLI/doctor |
| `plugins/adapters/` | OpenCode and OpenClaw harness adapters |
| `plugins/server/` | server plugins (GitHub) |
| `.migrations/` | generated Drizzle SQL migrations and snapshots |
| `test/unit/` | unit tests mirrored to their source path |
| `test/e2e/` | deterministic end-to-end suites named by surface |
| `scripts/` | opt-in harness roundtrips and release-tag checks outside `npm test` |

## Commands

| task | command |
|---|---|
| full deterministic suite | `npm test` |
| schema migration | `npm run db:generate -- --name <tag>` (commit the generated files) |
| opt-in OpenCode roundtrip | `npm run test:e2e:opencode` |
| CLI help | `node bin/winch.js --help` |

## Shared rules

- Commit messages follow Angular style: `type(scope): imperative subject`.
  Keep attribution trailers and session URLs out of commits and PR bodies.
  PR bodies are ordinary prose (what changed, why, how verified) with no winch
  item ids or `Backlog:`/`Backlog-Task:`/`Release:` marker lines.
- Comments state invariants, hazards and on-disk shapes; history and rationale
  belong in the commit message or PR body.
- Unit tests mirror their source file under `test/unit/`; move or delete the
  test with its source in the same change. E2E suites name the surface they
  drive and stay offline by stubbing only network or third-party binaries.
- A schema change appends a generated migration under `.migrations/`; never
  edit an already-applied migration.
- Update `README.md` and `docs/` when behaviour, configuration, CLI, MCP tool
  contracts, manifest or package files change.
- Do not publish packages, push tags, or merge product PRs without explicit
  approval.

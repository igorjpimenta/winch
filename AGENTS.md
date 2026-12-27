# Winch agent guide

Winch is a harness-neutral, pull-based delivery backlog served over MCP: epics,
stories and tasks with dependencies, leases, gates and webhook wakes, backed by
a local SQLite store. `README.md` is the user-facing overview and
`CONTRIBUTING.md` is the contributor workflow.

## Guides

| area | guide |
|---|---|
| coding standards | [.agents/rules/code-standards.md](.agents/rules/code-standards.md) |
| JavaScript idioms | [.agents/rules/javascript.md](.agents/rules/javascript.md) |
| placement of new code | [.agents/rules/folder-structures.md](.agents/rules/folder-structures.md) |
| release, versioning, CI contracts | [.agents/rules/release.md](.agents/rules/release.md) |
| testing priorities | [.agents/rules/tests.md](.agents/rules/tests.md) |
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
| `bin/winch.js` | CLI shim that calls `src/cli/index.js` |
| `src/cli/` | CLI dispatch and subcommands (`serve`, `items`, `capability`, `plugins`, `webhook`, `usage`) |
| `src/identity/` | caller identity validation, reserved assignment layers and usage-line helpers |
| `src/mcp/` | MCP stdio/HTTP servers and the JSON Schema→zod bridge |
| `src/store/` | SQLite schema, migrations ledger and store modules |
| `src/tools/` | MCP tool handlers and `TOOL_DEFS` schemas in `definitions.js` |
| `src/dispatch/` | webhook dispatch server and queue pump — one pump per store: `serve.lock` beside the DB, a second pump double-spawns children |
| `src/capabilities/` | capability registry, facts loader and layers (`repo`, `workspace`) |
| `src/plugins/` | server-plugin loader, manifest, migrations and `winch doctor` |
| `plugins/adapters/` | OpenCode and OpenClaw harness adapters |
| `plugins/server/` | server plugins (GitHub) |
| `.migrations/` | generated Drizzle SQL migrations, journal and snapshots |
| `test/unit/` | unit tests mirrored to their source path |
| `test/e2e/` | deterministic end-to-end suites named by surface |
| `scripts/` | CI gates (`check-calver.mjs`, `check-unit-mirrors.mjs`, `release-tag.mjs`), real-keyring `custody-selftest.mjs`, and opt-in harness roundtrips |

## Commands

| task | command |
|---|---|
| full deterministic suite | `npm test` |
| schema migration | `npm run db:generate -- --name <tag>` (commit the generated files) |
| apply schema migrations | `npm run db:migrate` |
| CalVer contract | `node scripts/check-calver.mjs --base origin/main` |
| unit-test mirror policy | `node scripts/check-unit-mirrors.mjs` |
| style rules on changed lines | `node scripts/check-style.mjs --base origin/main` (CI `style` job) |
| ESLint on changed JS | `node scripts/check-lint.mjs --base origin/main` (CI `style` job) |
| real-keyring custody selftest | `node scripts/custody-selftest.mjs` (creates **and deletes** a real OS-keyring entry `winch-github/token-key`) |
| opt-in OpenCode roundtrip | `npm run test:e2e:opencode` |
| CLI help | `node bin/winch.js --help` |

## Before you say you're done

- [ ] `npm test` green locally — CI re-runs it on ubuntu, macos and windows.
- [ ] Source or tests moved? `node scripts/check-unit-mirrors.mjs` green and
      the mirrored test moved in the same change.
- [ ] Schema change? `npm run db:generate -- --name <tag>` output committed,
      and a re-run leaves `.migrations/` clean.
- [ ] Behaviour changed? `README.md`, `docs/` and the owning package or
      capability README updated in the same PR.
- [ ] `node scripts/check-style.mjs --base origin/main` and
      `node scripts/check-lint.mjs --base origin/main` green (CI runs both as
      the `style` job), and touched code re-read against
      [.agents/rules/code-standards.md](.agents/rules/code-standards.md)
      (zod at the boundary, one transaction per transition, comments state
      invariants only).
- [ ] PR opened from `.github/PULL_REQUEST_TEMPLATE.md` — its checkboxes are
      the merge contract.

## Shared rules

- Commit messages follow Angular style: `type(scope): imperative subject` —
  allowed types are `feat`, `fix`, `docs`, `style`, `refactor`, `perf`,
  `test`, `build`, `ci`, `chore`, `revert`; the scope matches
  `[A-Za-z0-9._/-]+` and `!` marks a breaking change (CI's `commit_subjects`
  job is the rule). Keep attribution trailers and session URLs out of commits
  and PR bodies. PR bodies are ordinary prose (what changed, why, how
  verified) with no winch item ids or `Backlog:`/`Backlog-Task:`/`Release:`
  marker lines. Branch from `main` and reference issues with `Fixes #123`.
- CI contracts: the `verify` job name is the single branch-protection check —
  renaming it silently unprotects the branch; Windows installs with
  `npm ci --ignore-scripts`, so dependencies must ship prebuilds; POSIX steps
  on the Windows leg need `shell: bash`.
- Security reports go through the channel in `SECURITY.md`, never a public
  issue or PR. No CLA or DCO sign-off is required (`CONTRIBUTING.md`) — don't
  add `Signed-off-by`.
- Comments state invariants, hazards and on-disk shapes; history and rationale
  belong in the commit message or PR body.
- Unit tests mirror their source file under `test/unit/`; move or delete the
  test with its source in the same change. E2E suites name the surface they
  drive and stay offline by stubbing only network or third-party binaries.
- A schema change appends a generated migration under `.migrations/`; never
  edit an already-applied migration. Server-plugin schema migrations live under
  that plugin package's `.migrations/` and follow `plugins/server/AGENTS.md`.
- Update `README.md`, `docs/`, and the owning package or capability `README.md`
  when behaviour, configuration, CLI, MCP tool contracts, manifest or package
  files change.
- Do not publish packages, push tags, or merge product PRs without explicit
  approval.

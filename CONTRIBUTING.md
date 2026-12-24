# Contributing to winch

Thanks for taking the time to contribute. This project is maintained on a
best-effort basis; focused issues and small, tested pull requests are the
easiest to review.

## Local setup

Winch requires Node.js 22+.

```sh
git clone https://github.com/igorjpimenta/winch.git
cd winch
npm ci
npm test
node bin/winch.js --help
```

`npm test` runs the full `node --test` suite. `npm link` makes `winch` available
globally from your checkout.

## Tests

Tests live under `test/` and follow the contract in
[`test/AGENTS.md`](test/AGENTS.md):

- `test/unit/` proves one module's behaviour in process and mirrors its source
  path; `node scripts/check-unit-mirrors.mjs` enforces the rule.
- `test/e2e/` drives shipped entry points (CLI, MCP, git, disk) against real
  processes and stores. E2E files are named after the surface they exercise.
- Unit and e2e tests use `node:test` and `node:assert/strict`, one behaviour per
  `test()`, isolated temporary stores/directories cleaned up in `t.after`, and
  must stay deterministic and offline.
- Renaming or deleting a source file means moving, merging, or deleting its
  mirrored unit test in the same change.
- Opt-in harness roundtrips that need a model or credentials live in `scripts/`
  and are never part of `npm test` (`npm run test:e2e:opencode` runs the
  OpenCode roundtrip). `scripts/` also holds CI gates and the real keyring
  selftest; see [AGENTS.md](AGENTS.md) for the inventory.

## Pull requests

- Branch from `main` and keep each pull request focused on one change.
- Add or update tests for behaviour changes, following `test/AGENTS.md`.
- Update `README.md` and `docs/` when behaviour, configuration, CLI, or MCP
  tool contracts change.
- Schema changes need a generated migration committed under `.migrations/`
  (`npm run db:generate -- --name <tag>`), following
  [`.migrations/AGENTS.md`](.migrations/AGENTS.md). Plugin-owned schema
  migrations live under that plugin package's `.migrations/`; see
  [`plugins/server/AGENTS.md`](plugins/server/AGENTS.md). Do not edit an
  already-applied migration; append a new one.
- CI (`.github/workflows/ci.yml`) runs the CalVer contract, commit-subject and
  unit-mirror checks, schema/migration drift, the full suite and real
  per-platform custody selftests on pull requests and pushes to `main`.

## Commit and pull request style

Commit messages follow the Angular commit message convention:
`type(scope): imperative subject`. Use a scope when it helps locate the
change, keep the subject imperative, and use the body for what changed and
why. Examples from the project history:

```
feat(capability): declare verbs and expose generic capability actions
fix(repo): say why a git call failed, and stop two leaks
docs: point moved-module comments at their new paths
test: define test naming policy and mirror every unit test path to its source
```

Include test results in the commit body when useful. Pull request titles
follow the same Angular style. In the pull request body, describe what changed
and how it was verified, and reference related issues (for example `Fixes #123`
or `Addresses #123`). No attribution trailers or session URLs in commits or
PR bodies, and no internal backlog marker lines (`Backlog:`, `Release:`).

## Licensing and sign-off

Winch is MIT licensed (see [`LICENSE`](LICENSE)). By submitting a contribution,
you agree that it is provided under the same MIT License — inbound and
outbound licensing match.

No contributor license agreement (CLA) and no DCO sign-off
(`git commit -s`) are required.

## Issue labels

Maintainers use `good first issue` for issues suitable for newcomers and
`help wanted` for work that needs community help. If you want to take on an
issue carrying either label, comment on it first so effort is not duplicated.
See [`SUPPORT.md`](SUPPORT.md) for where to ask questions, and
[`SECURITY.md`](SECURITY.md) for reporting vulnerabilities privately.

## Code of Conduct

Participation in this project is governed by the
[Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md).

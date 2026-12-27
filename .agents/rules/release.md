# Release, versioning and CI contracts

The operator walkthrough is [`docs/releases.md`](../../docs/releases.md); this
file is the rule an agent follows when changing versions, dependencies or CI.
Commit-subject style lives in [root `AGENTS.md`](../../AGENTS.md); the
dependency rules in [`code-standards.md`](./code-standards.md).

## CalVer

Versions are `YYYY.MM.DD[-beta.N]`, enforced by `scripts/check-calver.mjs` in
CI's `calver` job. The contract:

- The date is **UTC today**, not the local date — a late-evening local bump
  can be a different UTC day.
- A version never moves backward, and a new day starts again at `-beta.1`;
  same-day rebuilds increment `-beta.2`, `-beta.3`, … contiguously.
- A package whose version this change does not touch stays **immutable** —
  never re-version as a side effect.
- Bumping core `@igorjpimenta/winch` aligns its exact pin in every other
  `package.json` in the same PR (the `calver` job fails otherwise).
- Every `package.json` anywhere in the repo (except `node_modules/`, `.git/`
  and `.migrations/`) carries a valid CalVer version — a fixture manifest
  fails CI too.

```bash
node scripts/check-calver.mjs --base origin/main   # what CI runs on PRs
```

## Dependencies

- A dependency change regenerates and commits `package-lock.json`: CI and the
  Dockerfile run `npm ci`, which fails on a drifted lockfile.
- Dependencies must ship prebuilds — the Windows leg installs with
  `npm ci --ignore-scripts` and nothing compiles on install.
- New runtime dependencies keep their own PR with the reason in the body
  ([`code-standards.md`](./code-standards.md#dependencies)).

## CI contracts (`.github/workflows/ci.yml`)

- The `verify` job name is the **single branch-protection check**; renaming it
  silently unprotects the branch.
- The `commit_subjects` job is the commit-type rule (types enumerated in root
  `AGENTS.md`).
- POSIX-syntax steps on the Windows leg need `shell: bash`.
- `scripts/release-tag.mjs` resolves `package.json` relative to the current
  working directory — the workflow's `working-directory` is load-bearing —
  and consumes `GITHUB_REF_NAME` plus the `tag`/`skip` keys it writes to
  `GITHUB_OUTPUT`.
- The style contract runs as the `style` job: `node scripts/check-style.mjs`
  (changed lines) plus `node scripts/check-lint.mjs` (changed JS via ESLint
  core rules) against `origin/<base>` — the job runs `npm ci` for the linter.

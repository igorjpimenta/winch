# Tests

Two layers of tests live under `test/`, both run by `npm test` (`node --test`):
`test/unit/` proves one module's behaviour in process, `test/e2e/` drives a
real process against real files and subprocesses. Opt-in harness roundtrips
that need a model or credentials live outside this tree in `scripts/` and are
never part of `npm test`.

## Unit tests mirror a source file

Every `*.test.js` under `test/unit/` belongs to one existing source file and
carries the same path. Strip `test/unit/` and `.test.js`, then the remainder
must name a `.js` or `.mjs` file at the repository root. `package.json` is the
one non-JS exception, covered by `test/unit/package.test.js`.

| test path | source it covers |
|---|---|
| `test/unit/src/<path>.test.js` | `src/<path>.js` or `src/<path>.mjs` |
| `test/unit/plugins/<path>.test.js` | `plugins/<path>.js` or `plugins/<path>.mjs` |
| `test/unit/scripts/<path>.test.js` | `scripts/<path>.js` or `scripts/<path>.mjs` |
| `test/unit/packages/winch-tui/src/<path>.test.js` | `packages/winch-tui/src/<path>.ts` |
| `test/unit/package.test.js` | `package.json` |

- A unit test file with no matching `.js`/`.mjs` source file is a violation.
  `node scripts/check-unit-mirrors.mjs` enforces the policy; CI runs it on every
  push and pull request.
- Name a test after the module that owns the behaviour, never after a
  scenario, a feature or a directory summary. Behaviour that spans modules goes
  in the owning module's test file.
- Renaming or deleting a source file moves, merges or deletes its test in the
  same change. Never add a source file only to give a test a name.
- Shared fixtures are not tests: `_helpers.js` and `_harness.js` sit beside the
  tests that import them and keep the underscore prefix.
- OpenTUI render specs live in `packages/winch-tui/test/*.spec.tsx`, run by
  `npm test` in that package with Bun, and share `test/_helpers.tsx`.
- OpenTUI render specs live in `packages/winch-tui/test/*.spec.tsx`, run by
  `npm test` in that package with Bun, and share `test/_helpers.tsx`.

## End-to-end tests name the surface

`test/e2e/` suites exercise the contract through the shipped entry points —
CLI, MCP, git, disk — so one file spans several modules and is named after the
surface it drives, not a source path: `test/e2e/capabilities/<name>.test.js`
for a capability. There is no mirrored-path rule here.

- Use real dependencies: actual git repositories, real CLI processes, a real
  store. Stub only the network or a third-party binary.
- Isolate the machine: a throwaway store and temp roots per test (`t.after`
  cleans them), never `~/.winch`; pin git config with `GIT_CONFIG_GLOBAL` /
  `GIT_CONFIG_SYSTEM` so a developer's config cannot change the outcome.
- Keep e2e tests deterministic and offline; anything needing a live model or
  remote host is an opt-in script in `scripts/`, not an e2e test.

## Writing one

- `node:test` + `node:assert/strict`; one behaviour per `test()`.
- Isolate state: a fresh temp directory or store per test, cleaned up in
  `t.after`; no shared writable globals across tests.
- `npm test` discovers every `test/**/*.test.js`; `npm run test:e2e:opencode`
  runs the opt-in harness roundtrip represented by `scripts/e2e-opencode.mjs`.

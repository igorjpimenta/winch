# Coding standards

These rules apply to all new code and to every touched line in this repository.
They complement the guides — [root `AGENTS.md`](../../AGENTS.md) for layout,
commands and shared rules, [`test/AGENTS.md`](../../test/AGENTS.md) for tests,
[`plugins/AGENTS.md`](../../plugins/AGENTS.md) for plugin placement — and do
not repeat them: where a guide owns a topic, that guide wins. Legacy code that
does not follow this document is **not** a style reference: follow this
document even when the neighbouring file does differently.

**Budget for adapting legacy.** Moving a file, extracting functions or
restructuring a module enters the same PR only while it fits: at most
**3 files beyond those the task needs**, and an adaptation diff no larger than
the change itself. Past that, make only the requested change with its test and
note the pending adaptation in the PR body. A small fix with no contract change
never moves a file.

## Structure

Each layer has one owner:

| Layer | Does | Does not |
|---|---|---|
| `src/tools/` | Validate input, call the store, format the tool result the model reads | SQL, transition rules |
| `src/store/` | The only place SQL runs. One module per aggregate; every multi-row transition inside one `BEGIN IMMEDIATE` transaction | MCP protocol, HTTP, harness specifics |
| `src/mcp/` | Transports (stdio/HTTP) and the JSON Schema→zod bridge | Business rules |
| `src/dispatch/` | Webhook dispatch server, envelope, queue pump | Item transitions (store calls only) |
| `src/cli/` | Subcommand dispatch and presentation | Business rules |
| `src/capabilities/`, `src/plugins/` | Registry/layers; plugin loader, manifest, doctor | SQL outside their own store modules |
| `src/*.js` (root) | One cross-cutting concern each (`config.js`, `hitl.js`, `readiness.js`, `version.js`) | An aggregate's rules |
| `plugins/<class>/<name>/winch/` | One publishable package under its class contract | Anything imported by `src/` |

Business rules live in the module of their domain, as small functions. Classes
exist only for real state; do not invent `XService` classes or module-level
singletons. Where each file lives: [`folder-structures.md`](./folder-structures.md).

Transactions never nest: a store method that opens `BEGIN IMMEDIATE` must not
be called from inside another transaction — there is no savepoint layering and
the second `BEGIN` throws. PRAGMAs (WAL, `busy_timeout`, FK-off-during-migrate)
live only in `src/store/db.js`.

Single sources:

- **Config:** only through `resolveConfig()` in `src/config.js` (the `SPEC`
  table). Never read `process.env` to source a **knob** outside it — the
  existing non-knob reads (passing the environment to a child process, `HOME`
  via `src/home.js`, store path and harness/identity declaration) are not a
  license for a new one. A new knob is a line in `SPEC` plus a row in
  [`docs/configuration.md`](../../docs/configuration.md) **and** the matching
  row in README's configuration table. Defaults live in `CONFIG_DEFAULTS` —
  never re-state one at the call site (`?? 90000`), or a knob change applies
  half-way.
- **Database path:** only through `src/store/paths.js`.
- **Schema and migrations:** tables/columns/indexes only in
  `src/store/schema.js`; SQL only generated into `.migrations/` by
  `npm run db:generate`. Never hand-write or edit a migration — the rules are
  in [`.migrations/AGENTS.md`](../../.migrations/AGENTS.md).
- **IDs:** only through `src/store/ids.js`.
- **Closed value sets** (statuses, kinds): only the exported constants in
  `src/store/schema.js` (`ITEM_STATUSES`, `ATTEMPT_STATUSES`, …). Compare
  against the constant, never a hand-typed string a typo would hide:

```js
if (!ATTEMPT_STATUSES.includes(row.status)) throw new Error(`unknown status: ${row.status}`);
```

## File size

- **File:** at most **300 lines**, counting blanks, imports and comments, in
  `src/` and `plugins/` alike. Two placement-forced singletons are exempt and
  must not be split — placement makes them the only home:
  `src/tools/definitions.js` and `src/store/schema.js`. The full offender list
  is inventory that rots in a doc — measure it instead:
  `find src plugins -name '*.js' | xargs wc -l | awk '$1>300'`. Largest
  non-exempt today: `plugins/server/github/winch/oauth.js` (476). A touched
  file stays within its current size unless the task *is* the extraction; a new
  file starts under 300.
- **Function:** at most **30 lines**, signature to last line. Over: extract
  named steps.

```js
// Good: each step has a name.
async function handleClaim(args) {
  const input = parseClaimInput(args);
  const identity = requireStampedIdentity(args._meta);
  const attempt = claimTask(input);
  return formatAttempt(attempt);
}
```

Avoid one function that validates, opens the transaction, writes three tables,
emits the dispatch event and formats the response.

## Conditionals and guard clauses

At most **3 levels** of nesting (`if`, `for`, `while`, `try`). End invalid
cases before the main flow, with an early return:

```js
// Prefer: guards first.
function claimable(row, now) {
  if (!row) return false;
  if (row.status !== "ready") return false;
  return now < row.leaseExpiresAt;
}
```

## Parameters

An exported function takes at most **3 parameters**; past that, one options
object. Private helpers of the module may reach 5. A zod-parsed input object
(tool args, config) is the natural options object — parse once at the boundary,
pass the parsed value inward.

```js
export function scheduleDelivery({ envelope, attempt, baseDelayMs, maxAttempts }) { ... }
```

## Types and validation

- No type checker is configured: plain `.js`, no build. Use JSDoc (`@param`,
  `@returns`) on exported functions whose object shape is not obvious from the
  call.
- **Anything from outside is `unknown` until validated** — the boundary table
  and the parse-once rule live in
  [`javascript.md`](./javascript.md#validation-at-the-boundary); this document
  only fixes where the parser lives (`SPEC` in `src/config.js`, the bridge in
  `src/mcp/schema.js`).
- A refusal the caller branches on is a value (`{ ok: false, code: "cycle",
  path }`, as `src/store/deps/policy.js` does), not an exception; exceptions
  are for conditions the caller cannot handle.

## Magic values

A number or string encoding a rule, limit or business concept becomes a named
`UPPER_SNAKE_CASE` module constant. If it varies by environment, it is a
`SPEC` entry. Trivial literals stay inline.

```js
const MAX_DFS_NODES = 500;
```

## Variables and flow

- Declare each variable where it is used; `const` by default, `let` when it is
  reassigned, never `var`.
- `better-sqlite3` is synchronous **by design** (WAL, `transaction()`): store
  calls are sync inside handlers. Do not wrap them in fake `async`; async
  belongs to I/O that actually is async (HTTP, child processes, MCP transport).

## Errors

- Catch the **specific** error you know how to translate; re-throw with a
  message naming what failed and why.
- Empty `catch` is forbidden. A boundary that must not die (dispatch pump, a
  tool handler, a server task) catches, logs, and says in a comment why the
  boundary eats the error.
- Never let a raw `Error` reach the MCP client: the tool result the model reads
  is formatted in `src/tools/`, and its message must say what failed.
- CLI exit codes are a contract scripts branch on: `0` success, `2` for usage
  and config refusals (`fail()`), `1` for handler failures and thrown errors.
  Keep a refusal's code consistent with what its caller already expects.

## Comments

The shared rule in [root `AGENTS.md`](../../AGENTS.md) is the test: comments
state **invariants, hazards and on-disk shapes**; history and rationale belong
in the commit message or PR body. Expanded:

- Comment only when the **why** is not obvious and a future edit would break it
  without knowing it: a hidden constraint of SQLite, drizzle, the MCP SDK or a
  harness; a subtle invariant (transaction boundaries, identity refusal,
  tarball whitelist); a discarded obvious alternative a reader would otherwise
  "fix" back; a hard-to-read expression.
- One or two lines, directly above the code they explain, in **English**.
- Never: what the code does restated in prose, the task/PR/caller
  ("fixes #204"), history ("before it…"), or commented-out code.
- Each `src/` module keeps the local convention of a one-line header stating
  what it owns and the rule it upholds (see `src/identity/index.js`,
  `src/config.js`, `src/store/index.js`). New modules get one; keep it about
  invariants, not news.

## Names

- English identifiers. Files in `kebab-case` (`ready-queue.js`), directories in
  lowercase, functions in `camelCase`, constants in `UPPER_SNAKE_CASE`.
- A function is a verb phrase (`claimTask`, `resolveConfig`, `appendEvent`); a
  boolean reads as a predicate (`isUsableLayer`, `hasCycle`).

## MCP tool descriptions

The description in `src/tools/definitions.js` is the prompt the model reads:
say what the tool does, what it costs or changes, and which tool to call before
it. An inaccurate or stale description is a functional bug, not wording —
change it in the same PR as the handler, and keep the definitions test
(`test/unit/src/tools/definitions.test.js`) green.

## Secrets and configuration

- No token, secret, API key or password in source, tests or fixtures — config
  or env only, resolved through `src/config.js`. Fixtures use fake values.
- Never log identity keys, tokens or payload content; logs carry names and
  counts (tool name, session key, attempt id).
- Compare secrets with `timingSafeEqual`, never `!==` — bearer checks in
  `src/mcp/http.js` and `src/dispatch/server.js` are timing-safe.
- Files that hold secrets (the SQLite store, `serve.lock`, anything written
  under `~/.winch`) are created with mode `0600`.
- HTTP surfaces bind loopback by default; a non-loopback bind requires an auth
  token (`WINCH_ALLOWED_HOSTS`, bearer) and an authenticated `/health`
  endpoint. The posture contract in `docs/webhooks.md` applies to every
  surface an agent adds.

## Dependencies

Do not add a dependency for what Node builtins already provide. This package
has **no build step**: a dependency that requires transpilation or bundling is
an architecture decision, not an `npm install`. New runtime dependencies go in
their own PR with the reason in the body. A dependency change regenerates and
commits `package-lock.json` — CI and Docker run `npm ci`, which fails on a
drifted lockfile — and the dependency must ship prebuilds (Windows installs
with `--ignore-scripts`).

## Verification

| Rule | How it is verified |
|---|---|
| Behaviour, store transitions, packaging boundaries | `npm test` — **CI runs the full suite on ubuntu, macos and windows** (`.github/workflows/ci.yml`, `test` job) |
| Unit tests mirror their source path | `node scripts/check-unit-mirrors.mjs`; CI runs it |
| Commit subjects follow Angular style | CI `commit_subjects` job |
| CalVer contract, schema ↔ migrations drift, custody selftest | CI `calver` job, the `generate` step and `scripts/custody-selftest.mjs` |
| Changed lines: file ≤ 300 (non-exempt), `process.env` knob outside config, SQL outside `src/store/`, empty `catch {}`, history comments, new source without its mirrored test | `node scripts/check-style.mjs --base origin/main` — CI `style` job |
| Changed JS: `var`, `==`, function ≤ 30, nesting ≤ 3, params ≤ 5 | `node scripts/check-lint.mjs --base origin/main` (ESLint core, `eslint.config.mjs`) — CI `style` job |
| Exported ≤ 3 params (beyond the 5 ceiling), zod at the boundary, one transaction per transition, comment quality | Not automated: re-read your diff against this document |

ESLint (core rules only — `eslint.config.mjs`) lints the JS changed since
`--base`: `node scripts/check-lint.mjs`. There is no formatter, type-checker
or coverage tool; the first PR that adds one should say so here.

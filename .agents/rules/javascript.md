# JavaScript

These rules apply to all JavaScript — `src/`, `plugins/`, `scripts/`, `bin/`,
`test/` — in new or changed code. They complement
[`code-standards.md`](./code-standards.md), whose limits apply to JS equally —
the file limit (≤ 300 lines) to `src/` and `plugins/`, its measurement scope,
with the two placement-forced singletons exempt; the function, parameter,
nesting and comment limits everywhere — and [`folder-structures.md`](./folder-structures.md), which says where
each file lives. Test paths and naming are owned by
[`test/AGENTS.md`](../../test/AGENTS.md); plugin invariants, by
[`plugins/AGENTS.md`](../../plugins/AGENTS.md). There is no frontend: harness
adapters are MCP clients, not UI. JS that contradicts these rules is not a
model — a touched file adopts them.

## Modules

- **ESM only.** `"type": "module"`; `import`/`export` everywhere. Relative
  imports carry the `.js` extension (`./store/index.js`).
- **Builtins use the `node:` prefix** (`node:fs`, `node:crypto`,
  `node:child_process`) — the pattern used across `src/` and `test/`.
- **No build step, no transpiler, no bundler.** Plain `.js` Node 22 runs
  as-is (`scripts/*.mjs` are plain ESM too). When in doubt, the boring form
  wins.
- One module = one concern, named by what it is (`dispatch/envelope.js`,
  `store/claims.js`). Index files exist where a package or layer already
  exposes one (`src/index.js` is the package entry, `src/store/index.js` the
  store facade).
- The identity slots (`winch_*`, the load-bearing `_meta`) are declared twice:
  `shapeFromJson` in both `src/mcp/stdio.js` and `src/mcp/http.js`. Add or
  rename a slot in **both** in the same PR — one transport alone silently
  stops stamping.

## Validation at the boundary

Everything crossing a process boundary is `unknown` until parsed:

| Boundary | Validator |
|---|---|
| MCP tool args | zod raw shape through the JSON Schema→zod bridge (`src/mcp/schema.js`, `zod/v4-mini`) |
| HTTP request body (dispatch server, MCP HTTP) | zod in `src/mcp/http.js` / `src/dispatch/` |
| `WINCH_*` env and config objects | `SPEC` parsers in `src/config.js` |
| DB rows into logic | the shape the store module returns; assume no absent field |

Validate once at the edge, pass the parsed value inward; inner functions do not
re-check it.

```js
// Edge: parse. Inward: trust.
const input = ClaimSchema.parse(args);
const attempt = claimTask(input);
```

The JSON Schema→zod bridge (`src/mcp/schema.js`) evaluates only `enum`,
`type`, `required` and `additionalProperties`. `pattern`, `format`,
`minLength` and friends written in a tool definition are **silently not
enforced** — never write one expecting protection; express the constraint in
the handler, or extend the bridge and its test in the same PR.

## Variables, comparisons, conditionals

- `const` by default, `let` when the value is reassigned, never `var`.
- Always `===` and `!==`.
- `??` for defaults when `0`, `''` or `false` are valid; `?.` instead of
  `a && a.b`.
- Ternary only between two simple values; never nested. More than two paths:
  guard clause or `switch`.
- A number or string with meaning becomes a named `UPPER_SNAKE_CASE` constant.

## Functions and async

- `function` declarations for a module's exports; arrow functions for callbacks
  and local helpers.
- Past 3 parameters: one options object (see
  [`code-standards.md`](./code-standards.md#parameters)).
- `async`/`await` for real I/O; no `.then()` chains. `better-sqlite3` calls
  are synchronous by design — do not wrap them in `async` out of habit.
- No floating promises: `await` the call or handle the rejection explicitly
  (`void deliver(x).catch(...)` for fire-and-forget inside a boundary). Never
  leave an unhandled rejection — Node crashes on it.
- Timers, servers and listeners a module opens are closed by the code that
  opened them (the CLI's shutdown path, the test's `t.after`).

## Output: stdout and stderr

- **stdout is the data channel** for CLI subcommands: results and JSON
  manifests on stdout, diagnostics on stderr (`src/cli/usage.js` documents the
  contract per command). A result on stderr — or a log line on stdout — breaks
  every pipe that consumes the CLI.
- `console.error`/`console.log` are legitimate only in CLI-facing paths that
  have no other channel. Inside store, tools and dispatch logic, report through
  the logger the entry point passed in — or stay silent.
- Debug leftovers (`console.log("here")`) do not reach the commit.
- The logger contract is `{ info, warn, error }`, always optional
  (`logger?.`), built only at the entry point (`makeLogger` in
  `src/cli/runtime.js`) and writing to stderr — store, tools and dispatch
  never construct a logger of their own (stdio JSON-RPC owns stdout).

## Errors

- Catch specific errors; translate with a message naming the failing input.
- No empty `catch`; a boundary that must survive logs and continues, with a
  comment saying why (see
  [`code-standards.md`](./code-standards.md#errors)).
- Never let a raw `Error` reach the MCP client: tool results are formatted in
  `src/tools/`, and the message the model reads must say what failed.

## Secrets

- No token, key or secret literal in code, test or fixture — config/env only.
- Never interpolate identity keys or payload content into log lines.

## Tests

`node:test` + `node:assert/strict`; unit tests mirror their source path under
`test/unit/`, e2e suites name the surface they drive. Structure, fixtures and
the real-store rule: [`test/AGENTS.md`](../../test/AGENTS.md). Testing
priorities: [`tests.md`](./tests.md).

## Verification

ESLint with core rules only (`eslint.config.mjs`) gates changed files —
`node scripts/check-lint.mjs --base origin/main` covers `no-var`, `eqeqeq`,
function length, nesting depth and the 5-param ceiling. No formatter or
type-checker: re-read the rest of your diff against this document; JSDoc
carries the contracts a type checker would.

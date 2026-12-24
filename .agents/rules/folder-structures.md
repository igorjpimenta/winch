# Where new code goes

The **inventory** of paths lives in the Layout table of
[root `AGENTS.md`](../../AGENTS.md); plugin packages in
[`plugins/AGENTS.md`](../../plugins/AGENTS.md); test paths in
[`test/AGENTS.md`](../../test/AGENTS.md); migrations in
[`.migrations/AGENTS.md`](../../.migrations/AGENTS.md). This file is the
**placement rules**: when you add or move something, which tree receives it.
Code rules (size, errors, comments) are in
[`code-standards.md`](./code-standards.md).

```text
src/
├── cli/              # subcommand dispatch and presentation
├── store/            # schema.js, db.js, paths.js, ids.js + one module per aggregate
├── tools/            # definitions.js + one handler per tool
├── mcp/              # stdio/HTTP transports, JSON Schema→zod bridge
├── dispatch/         # webhook dispatch: envelope, delivery, server, queue pump
├── identity/         # caller identity validation, reserved layers
├── capabilities/     # registry + layers (repo, workspace) — own AGENTS.md
├── plugins/          # server-plugin loader, manifest, doctor
└── <root modules>    # config.js, hitl.js, home.js, readiness.js, index.js, version.js, watcher.js

plugins/
├── adapters/<name>/winch/   # harness adapters — own AGENTS.md
├── server/<name>/winch/     # server plugins — own AGENTS.md
└── adapters/shared/         # canonical module copied into every adapter package

test/
├── unit/<path>.test.js      # mirrors its source path exactly
└── e2e/<surface>/           # named by the surface driven, not by a source path

scripts/                     # CI gates, release tooling, opt-in harness roundtrips
```

Do not create an empty folder or a layer to anticipate future work: create
only what the task needs. **File, folder and identifier names are English**,
`kebab-case` for files — the language of this repository is English.

## Placement rules

The same concern lives in exactly one place:

| If you are adding… | It goes… |
|---|---|
| A table, column, index or constraint | `src/store/schema.js`, then `npm run db:generate -- --name <tag>`; commit the generated files ([`.migrations/AGENTS.md`](../../.migrations/AGENTS.md)) |
| SQL for an aggregate | `src/store/<aggregate>.js` — nowhere else runs SQL (the legacy `prepare` calls in `src/dispatch/server.js` are the known exception; `check-style.mjs` flags new SQL outside the store and no new exception is added) |
| An MCP tool | definition in `src/tools/definitions.js`, handler in `src/tools/<verb>.js`, mirrored test under `test/unit/src/tools/` |
| A config knob | `SPEC` in `src/config.js` + a row in `docs/configuration.md` and README's configuration table |
| A CLI subcommand | `src/cli/` (dispatch entry + one module), help text in its usage module |
| A dispatch/webhook behaviour | `src/dispatch/` (envelope/delivery/server), transitions delegated to `src/store/` |
| A cross-cutting concern used by several layers | one root module in `src/<concern>.js` — one concern per file |
| A capability verb or layer | `src/capabilities/` per its own `AGENTS.md` and `README.md` — never ad hoc |
| A harness adapter or server plugin | `plugins/<class>/<name>/winch/` under that class's `AGENTS.md` — never a branch on harness inside `src/` |
| A shared test fixture | `_helpers.js` / `_harness.js` beside the tests that import it |
| A CI gate or release helper | `scripts/*.mjs` with its mirrored test under `test/unit/scripts/` |

Names forbidden for new code: `common`, `misc`, `helpers` at repo root, and a
generic `utils.js` inside an aggregate. Shared code lives with the layer that
owns it (`src/store/core.js` for store-wide queries).

## Moving a file

A touched legacy file moves to its new place in the same PR (imports updated),
within the adaptation budget of
[`code-standards.md`](./code-standards.md): a small fix with no contract
change does not move a file. The move is its own commit, done with `git mv`
and no behaviour change — the diff stays readable and `git blame` follows.
Renaming or deleting a source file moves, merges or deletes its mirrored unit
test in the same change ([`test/AGENTS.md`](../../test/AGENTS.md)).

## Exceptions to "touched, moves"

- **`src/store/schema.js` and `.migrations/`** never move or reorder:
  drizzle-kit walks the snapshot lineage in `.migrations/meta`, and CI fails
  when `generate` changes the tree.
- **`plugins/adapters/shared/tool-use.js`** stays canonical; adapters ship an
  identical copy (see `plugins/adapters/AGENTS.md`) — edit the shared file and
  re-copy, never diverge the copies.
- **`scripts/`** holds what CI and the release line invoke by path; a recurring
  need becomes a module with a test, a one-off need is answered by the CLI.
- **A file another open PR also changes:** agree before moving, to avoid a
  rename conflict.

# Server plugins

Server plugins live under `plugins/server/<name>/winch/` and are loaded into
winch from the fixed manifest `~/.winch/plugins.json`. They run inside winch,
may declare migrations, extend existing capabilities, add a CLI namespace and
run long-lived server tasks. Core owns the host; a plugin owns its provider
code and tables. The host contract and manifest live in [README.md](README.md).
The operator console `plugins/server/tui/winch/` is a standalone client
package beside the plugins, launched by `winch tui`; it is not a manifest-loaded
server plugin.

## Layout

| path | holds |
|---|---|
| `plugins/server/<name>/winch/index.js` | plugin export, version/core check, `register(api)` and optional `diagnose()` |
| `plugins/server/<name>/winch/schema.js` | Drizzle schema for the plugin's own tables |
| `plugins/server/<name>/winch/drizzle.config.js` | drizzle-kit config generating `.migrations/` from `schema.js` |
| `plugins/server/<name>/winch/.migrations/` | generated SQL, `meta/_journal.json` and snapshots |
| `plugins/server/<name>/winch/migrations.js` | loads the journal into ordered `{ id, sql }` entries |
| `plugins/server/<name>/winch/README.md` | install, manifest pin, env, behavior and files |
| `test/unit/plugins/server/<name>/winch/` | mirrored unit tests |

Concern modules sit beside `index.js` when the plugin grows beyond one layer;
each package ships every imported module in `package.json` `files`.

## Registration contract

- The exported `version` must equal the package's `package.json` version and
  the manifest pin, and the package's exact `@igorjpimenta/winch` dependency
  must equal the running core version. Plugin and core versions are separate
  release lines and need not be equal. A mismatch, unknown manifest shape,
  missing entry point, duplicate name/namespace/verb/read key, invalid export
  or synchronous registration error refuses startup before the store opens.
- `register(api)` is synchronous and uses only `registerMigrations`,
  `extendCapability`, `registerCommands` and `registerServerTask`.
- A plugin extends an existing capability; it never creates one. Extension
  verbs/actions/read keys must not collide with core or another plugin.
- Plugin code imports only the public root exports of `@igorjpimenta/winch`,
  never core internals. Credential failures disable only the plugin: core
  capabilities stay available and the plugin reports a machine-readable
  `disabled` / `reason` state through `diagnose()` and its read extension.
- Server tasks run only in long-lived server commands after the transport is
  listening, honor the abort signal, and stop on shutdown. A start failure
  stops tasks already started and refuses the server command.

## Migrations

- `schema.js` is the source of truth for plugin-owned tables; generate SQL,
  journal and snapshots with drizzle-kit from `drizzle.config.js` into
  `.migrations/`. `migrations.js` reads `meta/_journal.json` and each
  `<tag>.sql` into `{ id, sql }`.
- Core owns the `plugin_migrations` ledger (`plugin`, `migration_id`,
  `checksum`, `applied_at`). Migrations run after core migrations in id order
  inside one transaction per plugin; a failed statement rolls back that
  plugin's pending set.
- Applied migrations are immutable: an unknown applied id, changed checksum,
  inserted earlier migration or downgraded declaration refuses startup. Append
  a new migration instead of editing an applied file.
- A plugin creates or alters only its own tables; never touch core tables.

## Adding or changing one

1. Keep the package at `plugins/server/<name>/winch/` with its own CalVer
   version, exact `@igorjpimenta/winch` dependency, README and package files
   list (include `schema.js` and `.migrations/`).
2. Define or change tables in `schema.js`, then run drizzle-kit through
   `drizzle.config.js` and commit the generated `.migrations/` files. Keep the
   runtime loader (`migrations.js`) reading the journal in order.
3. Wire `registerMigrations`, capability extensions, commands and server tasks
   in `index.js`; add `diagnose()` when the plugin owns credential state.
4. Document install, manifest pin, environment, commands/verbs, disabled states
   and files in the package README; update [README.md](README.md) when the
   host contract or available plugins table changes.
5. Add or move mirrored tests under
   `test/unit/plugins/server/<name>/winch/`; cover registration, migrations,
   disabled behavior and command/task paths.
6. Update the release table in [docs/releases.md](../../docs/releases.md) and
   the matching publish job's `working-directory` in
   `.github/workflows/publish.yml`.

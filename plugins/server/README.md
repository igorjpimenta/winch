# Server plugins

Server plugins live under `plugins/server/<name>/winch/` and are loaded by
winch from the fixed manifest `~/.winch/plugins.json`. They run inside winch:
each may declare migrations, extend existing capabilities, add a CLI namespace
and run background server tasks. They are not harness adapters and carry an
exact `@igorjpimenta/winch` dependency.

See [Plugins](../README.md) for the two-class overview and
[Harness adapters](../adapters/README.md) for host-side adapters.
Contributor and agent invariants: [AGENTS.md](AGENTS.md).

A server plugin is a separate layer from a capability: a capability owns an
item layer and its registry toggle, while a server plugin contributes
migrations, extends existing capabilities, adds a CLI namespace and can run
background server tasks.

## Available plugins

| plugin | package | contributes | release line | mechanics |
|---|---|---|---|---|
| `github` | `@igorjpimenta/winch-github` | `repo` `prepare` verbs `create`, `push`, `pr_open`, `sync`; local-only `github` block in the `repo` read | `winch-github-<calver>` | [GitHub plugin](github/winch/README.md) |

## Manifest

The manifest is fixed at `~/.winch/plugins.json`. It is a JSON object with a
`plugins` object mapping each package name or absolute path to the exact CalVer
version winch must load:

```json
{
  "plugins": {
    "@igorjpimenta/winch-github": "<installed-calver>"
  }
}
```

| manifest key | resolves to | rule |
|---|---|---|
| package name | `~/.winch/node_modules/<package>/` | must carry the exact pin; ranges and dist-tags are refused |
| absolute path | the directory itself | loaded in place; `winch doctor` reports it as `manual-path` and never installs it |

The manifest reader rejects duplicate JSON keys, unknown shapes, non-exact
pins and package names that are not valid package specs. An absent manifest
means no plugins are loaded.

## Startup contract

Every manifest entry is checked before the store opens. A malformed manifest,
unresolved package, package-name mismatch, installed or exported version
mismatch, missing entry point, import failure, core-version mismatch, invalid
export, synchronous-registration failure, duplicate plugin name or migration
failure refuses startup.

A loaded package exports `name`, `version`, and a synchronous `register(api)`
function. `version` must equal both the package version and the manifest pin,
and its exact `@igorjpimenta/winch` dependency must equal the running core
version. The plugin may also export `diagnose({ env, dbPath })` for
`winch doctor`; it returns plugin-owned credential state, not package metadata.

| registration call | effect |
|---|---|
| `registerMigrations(migrations)` | declares ordered plugin migrations (`{ id, sql }`), applied transactionally into `plugin_migrations` |
| `extendCapability(target, extension)` | adds `verbs`, `actions` and/or a `read` extension to an existing capability |
| `registerCommands(namespace, handler)` | exposes `winch plugins <namespace> …` with a unique namespace |
| `registerServerTask(name, start)` | registers a uniquely named long-lived server task |

`extendCapability` refuses unknown targets, duplicate verbs/actions, undeclared
actions, invalid verb metadata (including malformed `risk` declarations) and
duplicate read keys when reads merge. Extensions use the same verb classes,
argument validation, ownership gates and result envelope as core verbs. A verb
may declare `risk: { humanReview, when?, unless?, flags?, flagArgs? }` for the
ask-approval risk gate; omitting `risk` loads but classifies the verb as
unclassified destructive and routes an approved call to a human. A plugin
cannot create a new capability; it extends one that exists. Core returns its public plugin surface from
`@igorjpimenta/winch` (`src/index.js`), including artifact and generic HITL
helpers; plugins never import core internals.

## Migrations

Core owns the `plugin_migrations` ledger (`plugin`, `migration_id`, `checksum`,
`applied_at`). Each plugin declares its own migrations and creates only its own
tables. Migrations run after core migrations in id order inside a transaction
per plugin, and a failed statement rolls back that plugin's pending set.

Plugin packages use core's Drizzle migration layout: a Drizzle schema and
`drizzle.config.js` generate SQL files, `meta/_journal.json` and snapshots under
the package's `.migrations/` directory. The plugin's migration module reads that
journal into ordered `{ id, sql }` entries and passes them to
`registerMigrations`; the core runner applies them and records each SQL file's
checksum in `plugin_migrations`.

An applied migration is immutable: its SHA-256 checksum and position must match
the declared prefix on every open. An unknown applied id, changed checksum,
inserted earlier migration or downgraded declaration refuses startup.

## CLI and doctor

```sh
winch plugins <namespace> <subcommand> …
winch doctor [--fix]
```

`winch plugins` dispatches to the namespace registered by a loaded plugin.
Unknown namespaces report the loaded plugin names.

`winch doctor` reads manifest pins, package metadata and static exported
versions without calling `register()` or opening the store. It reports three
check kinds:

| check | reports |
|---|---|
| `manifest` | path, existence, entries and parse/shape error |
| `plugin` | declared pin, installed version, exported version, core dependency, entry file and package status (`ok`, `missing`, `version-mismatch`, `core-mismatch`, `invalid-package`, `manual-path`) |
| `credential` | plugin `diagnose()` state: `ok` or `disabled`, with `reason` and `connected` |

`winch doctor --fix` runs exact `npm install` into `~/.winch` only for npm
entries that are missing or version-mismatched, then re-checks. It never edits
the manifest, installs core, or repairs absolute-path entries. A malformed
manifest installs nothing. Credential checks are diagnostic: a disabled plugin
still reports `ok: true` for that check and does not fail doctor or `--fix`.

## Disabled plugins

Credential or external-auth failures disable only the plugin that owns them.
The plugin remains loaded and its verbs and reads remain registered; its own
contract decides what refuses and reports the machine-readable reason. Core
capabilities stay available. A plugin can surface this state through
`diagnose()` and its capability read extension; the GitHub plugin uses
`disabled` and `reason` fields and refuses its verbs with
`plugin disabled: <reason>`.

## Server tasks

Server tasks run only in long-lived server commands — `serve --mcp stdio`,
`serve --mcp http` and `webhook serve` — after the transport is listening.
One-shot CLI commands, tests and tool calls never start them. On shutdown or
stdio end, the host aborts the task signal, awaits each task's `stop()`, then
closes the server and store. A task that fails to start aborts the already
started tasks and refuses the server command.

## Adding a server plugin

A server plugin package lives under `plugins/server/<name>/winch/` with its own
CalVer version, exact `@igorjpimenta/winch` dependency, root export and README.
Add its manifest install snippet and environment table to its README, define
its tables in a Drizzle schema and generate them into its own `.migrations/`
directory, and document its interface here or in its package page. Release
lines and publish order are in [Releases](../../docs/releases.md).

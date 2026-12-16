# Plugins

Two plugin classes live under `plugins/`, loaded by different hosts and with
different contracts. This file is the general guide for contributors and
agents; the class guides hold the invariants:

| class | directory | loaded by | docs | agent guide |
|---|---|---|---|---|
| harness adapters | `plugins/adapters/<name>/winch/` | the agent harness | [adapters/README.md](adapters/README.md) | [adapters/AGENTS.md](adapters/AGENTS.md) |
| server plugins | `plugins/server/<name>/winch/` | winch from `~/.winch/plugins.json` | [server/README.md](server/README.md) | [server/AGENTS.md](server/AGENTS.md) |

The user-facing overview is [README.md](README.md); class contracts live in
their READMEs, and release lines in [docs/releases.md](../docs/releases.md).

## Layout

| path | holds |
|---|---|
| `plugins/README.md` | the two-class overview and links |
| `plugins/adapters/README.md` | harness identity, dispatch, usage and setup |
| `plugins/adapters/AGENTS.md` | adapter invariants and build procedure |
| `plugins/server/README.md` | manifest, host contract, migrations, CLI/doctor, tasks |
| `plugins/server/AGENTS.md` | server-plugin invariants and build procedure |
| `plugins/<class>/<name>/winch/` | one publishable package with its own `package.json`, README and source |
| `test/unit/plugins/<class>/<name>/winch/` | its mirrored unit tests |

## Shared rules

- A package directory lives at `plugins/<class>/<name>/winch/`; its npm name is
  `@igorjpimenta/winch-<name>`. Keep `repository.directory`, the publish
  workflow `working-directory` and docs paths in sync when moving a package.
- Each package keeps its own CalVer `version` and release line. Harness adapters
  have no `@igorjpimenta/winch` dependency; server plugins depend on the exact
  core version they were built for.
- Ship `README.md` in `package.json` `files` alongside every local module the
  entry imports. The npm tarball is a whitelist.
- Unit tests mirror the source path under `test/unit/plugins/` and shared
  fixtures keep the `_helpers.js` prefix, per [Tests](../test/AGENTS.md).
  Renaming or moving a source file moves its test in the same change.
- Commit messages follow Angular style: `type(scope): imperative subject`.
  Keep comments to invariants, hazards and on-disk shapes; history belongs in
  the commit message.
- Update the relevant README when behavior, configuration, CLI, manifest,
  migrations or package files change.

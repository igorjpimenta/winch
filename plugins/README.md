# Plugins

`plugins/` holds two classes of packages. Both integrate winch with a host,
but they are loaded by different sides and have different contracts.

| class | directory | loaded by | packages | docs |
|---|---|---|---|---|
| harness adapters | `plugins/adapters/<name>/winch/` | the agent harness (OpenClaw extensions, OpenCode plugin config) | `@igorjpimenta/winch-openclaw`, `@igorjpimenta/winch-opencode` | [Harness adapters](adapters/README.md) |
| server plugins | `plugins/server/<name>/winch/` | winch from the fixed manifest `~/.winch/plugins.json` | `@igorjpimenta/winch-github` | [Server plugins](server/README.md) |

The operator console `@igorjpimenta/winch-tui` lives at
`plugins/server/tui/winch/` beside the server plugins as a client package,
launched with `winch tui` rather than loaded from the manifest.

Harness adapters run inside the agent harness: they stamp caller identity on
winch MCP calls, receive dispatch wakes, start sessions and report usage. They
are host-side packages, not loaded by winch, and have no `@igorjpimenta/winch`
dependency. Their identity contract, setup and dispatch behavior live in
[`adapters/README.md`](adapters/README.md).

Server plugins run inside winch. Each is an optional package loaded from the
manifest; it may declare migrations, extend existing capabilities, add a CLI
namespace and run background server tasks. Core holds the plugin host and
exposes the public root exports plugins import; it does not contain
provider-specific plugin code. The manifest, startup contract, migrations,
CLI/doctor, disabled state and server tasks live in
[`server/README.md`](server/README.md).

## Layout

```
plugins/
  README.md              # this overview
  adapters/
    README.md            # harness-side identity, dispatch and setup
    <name>/winch/        # OpenClaw, OpenCode packages
  server/
    README.md            # manifest-loaded plugin host contract
    <name>/winch/        # GitHub and future winch plugins
```

Every package keeps its own `package.json`, README and tests. Unit tests mirror
the package path under `test/unit/plugins/adapters/<name>/winch/` or
`test/unit/plugins/server/<name>/winch/` per [Tests](../test/AGENTS.md).
Release lines and publish order are in [Releases](../docs/releases.md).
Build invariants and procedures live in [AGENTS.md](AGENTS.md), with class
guides in [adapters/AGENTS.md](adapters/AGENTS.md) and
[server/AGENTS.md](server/AGENTS.md).

A server plugin is a separate layer from a capability: a capability owns an
item layer and its registry toggle, while a server plugin contributes
migrations, extends existing capabilities, adds a CLI namespace and can run
background server tasks. Capabilities are documented in
[Capabilities](../src/capabilities/README.md).

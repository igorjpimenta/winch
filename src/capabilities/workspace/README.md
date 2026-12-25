# `workspace`

**Promise.** Every task gets a directory winch owns — created with the task,
named after its id, and kept until the item closes.

## At a glance

| | |
|---|---|
| appears on | tasks |
| layer table | `workspaces` — one row per task |
| requires | — |
| settings | `root`, `retentionMs` |
| satisfied by | the row itself; there is no verb to run |
| network | none |
| shared contract | [capabilities](../README.md) |

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> active: task created while on, or first claim / wake / provision
  active --> draining: capability switched off
  draining --> active: capability switched on
  active --> [*]: item closed, then the sweep
  draining --> [*]: item closed, then the sweep
```

| moment | what runs | what is written |
|---|---|---|
| task create while on | the item's insert transaction | row `active` + directory |
| first claim, first wake | `ensure` | row + directory if missing; `mkdir` if present |
| operator asks | `winch capability provision workspace --item ID` | the same `ensure`, refused while off |
| capability switched off | `set` | every `active` row becomes `draining`; nothing deleted |
| capability switched on | `set` | every `draining` row becomes `active` in place |
| item closed, `retentionMs` elapsed | dispatch sweep | row + directory, in that order |

`ensure` is idempotent and never touches `state`, so a wake cannot resurrect a
capability that is off. A directory that vanished under a live row is recreated
from the row's `path`; the id decides the name, so a reopened item gets the same
path back without a tombstone.

## Settings

| setting | default | meaning | refused when |
|---|---|---|---|
| `root` | `<db dir>/workspaces` | parent of every task's directory | empty, not a string, or not absolute |
| `retentionMs` | `0` | how long a closed item's directory survives | not a non-negative integer |

The root is deployment state on the capability row, not an environment
variable. It is read when a directory is created, so the next layer picks up a
new root without a restart; a `path` already written is never relocated.

## Surfaces

One table for every way to reach the capability, so "can an agent do this?" is
answered without reading two sections. Declaration and enforcement are the
shared MCP contract ([capabilities](../README.md#declaring-a-need));
the rows below are what is specific to `workspace`.

| surface | call | does | access | network |
|---|---|---|---|---|
| CLI | `winch capability set workspace --config '{"root": "/srv/winch/workspaces"}'` | writes the root | write | no |
| CLI | `winch capability set workspace --disabled` / `--enabled` | drains or promotes every layer, in the toggle's transaction | write | no |
| CLI | `winch capability provision workspace --item ID` | creates a missing layer; refused when off | write | no |
| CLI | `winch capability list` | toggles and settings per capability | read | no |
| MCP tool | `backlog_capability_read({ name: "workspace", itemId })` | this item's data block | read | no |
| MCP tool | `backlog_capability_describe({ capability: "workspace"[, verb] })` | verbs, or one verb's `args` JSON Schema | read | no |
| MCP tool | `backlog_capability_prepare` verb `provision` | creates the missing task directory; requires the item assigned to the caller | write | no |
| MCP tool | `backlog_capability_list()` | names, `verbs`, `summary`, `satisfiedBy` | read | no |
| MCP, at plan time | `backlog_plan` / `backlog_append` with `capabilities: ["workspace"]` | records the declaration, allocates nothing | write | no |
| MCP, at assign | `backlog_assign` | refuses `ready` while the declaration is unmet | gate | no |
| HTTP | `GET /capabilities/workspace?item=TASK-…` | the same block as `backlog_capability_read` | read | no |
| HTTP | `GET /capabilities` | the same list as `backlog_capability_list` | read | no |

Nothing here touches the network: a directory is local state. The only verb
is `provision` (class `prepare`), idempotent and reachable from the CLI or
`backlog_capability_prepare`. It declares `risk: { humanReview: false }`:
provisioning creates a missing directory and never destroys data.

Draining has no deadline on purpose: the directory may be a running session's
working tree, and closing the item is what releases it.

## Reading it

```json
{ "name": "workspace", "itemId": "TASK-…", "enabled": true,
  "data": { "state": "active", "path": "/…/TASK-…", "since": 1796961805987, "exists": true } }
```

| field | meaning |
|---|---|
| `state` | `active` or `draining`; `null` when the item has no layer |
| `path` | absolute directory, `<root>/<item_id>` |
| `since` | when the row last changed state |
| `exists` | a `stat` of `path` — never creates or repairs |

The wake carries the name only; an adapter that needs the path fetches
`backlog_capability_read` (or `GET /capabilities/workspace?item=…`) and falls
back to the process cwd when the read fails.

## Failures

| you see | cause | what to do |
|---|---|---|
| `unmet: "off"` | the capability is disabled | `winch capability set workspace --enabled` |
| `unmet: "unbound"` | the task predates the toggle and has no row | claim it, wake it, or `provision` |
| `exists: false` beside a `path` | the directory was deleted out of band | a claim or wake repairs it; a read never does |
| `unknown config key` / `must be absolute` | typo, or a relative root | fix the JSON; the old root stays in force |
| `workspace is off` on `provision` | provisioning while disabled | enable first |

## Boundaries

- The sweep deletes; it never archives. Point `root` at storage with its own
  retention if the files must outlive the item.
- Nothing relocates a written `path`; a new root applies to the next layer.
- While the capability is off, no row is created and no layer is deleted.
- Directories are named after the item id, sanitized so a delete target is
  always inside the root.
- `path` is unique across the layer table: one directory, one row.

## In the code

| file | holds |
|---|---|
| `src/capabilities/workspace/index.js` | `meta`, `ensureWorkspace`, and the layer assembly |
| `src/capabilities/workspace/settings.js` | config, `root`, `retentionMs`, path derivation, `validate` |
| `src/capabilities/workspace/reads.js` | `get` and `read` |
| `src/capabilities/workspace/lifecycle.js` | `create`, `ensure`, `drain`, `promote`, `drop`, the sweep query |
| `src/capabilities/index.js` | registry, `itemKey`, satisfaction, close sweep |
| `src/store/capabilities.js` | toggles, settings, `provision` |
| `test/unit/src/capabilities/workspace/index.test.js` | layer behaviour, paths, draining |

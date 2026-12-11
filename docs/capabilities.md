# Capabilities

A capability is something a deployment has turned on that gives items
something extra: a directory, an endpoint, a runner. Winch keeps two things
apart:

- the **registry** (`capabilities`) — one toggle and its settings per
  capability this deployment has touched;
- the **layer** — the per-item data the capability owns, in its own table.

## Available capabilities

| capability | applies to | adds | layer table | config |
|---|---|---|---|---|
| `workspace` | tasks | a directory winch owns per task; a receiver runs the session in it | `workspaces` | `root`, `retentionMs` |

## The registry

Capabilities are toggles, not code paths. The vocabulary, the prerequisites
and what happens when one is absent live in code; the table stores only state.
A missing row means "not toggled": `enabled()` reports it as on — for a name
this build implements. A row naming no module is off everywhere: it is left
out of `names()` and of the item's `capabilities`, and `set()` refuses it.

| column | meaning |
|---|---|
| `name` | capability name (`workspace`, …); the identity and lookup key |
| `enabled` | `1` / `0` toggle |
| `config_json` | capability-specific settings, `{}` when it has none |
| `updated_at` | when the row last changed |

## Capabilities are code

Each capability is a module under `src/capabilities/` and declares:

- `meta` — its name, the item kinds it applies to, and the layer table if it
  has one;
- `validate(config)` — refuses settings the capability cannot honor, called
  before the row is written;
- its layer API when it has one (`create`, `ensure`, `provision`, `read`,
  `drop`, …);
- the helpers its consumers call.

`src/capabilities/index.js` maps the modules, builds the registry instance and
derives an item's capability list. `src/store/capabilities.js` stores the
toggles and is the single choke point: `get`, `enabled`, `names`, `set`,
`list`, `read`, `provision`.

Adding a capability is a module, a `CAPABILITIES` entry, a layer table and its
migration if it owns per-item data, and a seed row when it ships on. It also
needs its hooks where the layer must exist before it is announced — for
`workspace`, task creation, claim and wake delivery. The registry needs no
change: `set()` drains or promotes whatever layer the module exposes.

## Layers

A layer is one row per item, keyed by `item_id` and cascading from `items`. The
mechanic is the same for every capability:

```mermaid
flowchart LR
  N[no layer] -->|item created while on| A[active]
  N -->|first ensure while on| A
  A -->|capability off: drain| D[draining]
  D -->|capability on: promote| A
  A -->|item closed| X[row and resource removed]
  D -->|item closed| X
```

- The row is created with the item while the capability is on, or lazily the
  first time something needs it. `ensure` is idempotent and never changes
  `state`, so a wake cannot resurrect a capability that is off.
- Switching the capability off moves every `active` row to `draining` in the
  same transaction as the toggle: a running receiver keeps what it already has
  until the item closes, no new row is created, and nothing is deleted.
- Switching it on promotes `draining` back to `active` in place. Enabling never
  invents a row for an item that had none.
- Closing an item drops its row together with whatever the capability owns.
  Cleanup is a sweep off the dispatch tick, never part of the status write.
- Nothing about a layer is stored on `items`; it reaches the item read already
  derived.

## Item contract

Every item read carries both:

- `tags` — the requirements recorded in `item_tags`; independent of any
  capability.
- `capabilities` — the enabled registry names that apply to the item's kind,
  plus any live layer. A draining layer stays listed so a resumed session keeps
  what it already has; a name no module implements is never listed. Neither is
  a column on `items`.

## Reading a capability

The wake payload names capabilities, never their data: a task with a layer gets
`"capabilities": ["workspace"]` and no path. A receiver reads one capability
with either surface and lists the registry with either of the other two:

- `backlog_capability_read({ name: "workspace", itemId })`
- `GET /capabilities/workspace?item=TASK-…`
- `backlog_capability_list()`
- `GET /capabilities`

The read returns the item's half in `data`, shaped by the capability itself:

```json
{ "name": "workspace", "itemId": "TASK-…", "enabled": true,
  "data": { "state": "active", "path": "/…/TASK-…", "since": 1796961805987, "exists": true } }
```

```mermaid
flowchart LR
  W["wake names the capability"] --> R["read(name, item)"]
  R --> K{"name is a module?"}
  K -->|no| X["not_found: a typo is not a state"]
  K -->|yes| G{"applies to this kind?"}
  G -->|no| F["enabled: false, data: {}"]
  G -->|yes| L{layer row?}
  L -->|yes| P["data: state, path, since, exists"]
  L -->|no| Z["data: state null, path null, since null, exists false"]
```

`data` is `{}` for an item the capability does not apply to, and its fields are
`null` (or `false`, for `exists`) when the item has no layer. A capability
without a layer reports `{}` and its data lives in its own read. Unknown
capability names answer `not_found`, the same way an unknown item does. All
reads are side-effect free: a read never creates a directory or a row, so
polling one can never provision.

The list surfaces return names and toggles only — `[{ "name": "workspace",
"enabled": true }]`. Settings are operator state and are not exposed over MCP
or HTTP.

## `workspace`

| column | meaning |
|---|---|
| `item_id` | the task; primary key, one row per task, cascades from `items` |
| `path` | absolute directory |
| `state` | `active` or `draining` |
| `created_at`, `updated_at` | row timestamps |

```mermaid
flowchart TD
  S["task created, or first wake"] --> E{"capability enabled?"}
  E -->|no| N["no layer; the wake names no capability"]
  E -->|yes| H{"row exists?"}
  H -->|yes| M["mkdir row.path, keep state"]
  H -->|no| C["root = config.root, else db-dir/workspaces"]
  C --> D["mkdir root/item_id, insert row: active"]
```

### How a task gets its workspace

`workspace` applies to tasks only; a story or an epic is never offered it.

- **With the task, while the capability is on.** The row and the directory are
  created inside the task's insert transaction, so a create that rolls back
  leaves neither behind.
- **Lazily otherwise.** A task created while the capability was off gets its
  layer on the first claim or the first wake: `backlog_claim` ensures it before
  taking the task, and delivery ensures it before a wake leaves, so no receiver
  is told `workspace` and then finds no directory behind it.
- **Only while the capability is on.** `ensure` is idempotent, recreates a
  directory that vanished from the row it already has, and never changes
  `state`, so a wake cannot resurrect a draining layer.
- **Named after the item id.** A closed-and-reopened task gets the same path
  back without a tombstone.
- **Provisioned on demand.** A task that predates the toggle can be given its
  layer without waiting for a claim: `winch capability provision workspace
  --item TASK-…`. It refuses while the capability is off, and does nothing when
  the row already exists.
- **Removed after close.** The next dispatch sweep drops the row and the
  directory together; the `workspace.removed` event keeps the path for audit.
  `retentionMs` delays the sweep by that long after the item's `closed_at`, so a
  finished task's files survive a review window. Unset or `0` means the next
  sweep. The sweep deletes; it never archives — point the root at storage with
  its own retention if the files must outlive the item.

### The root

The parent of the per-task directories is deployment state: it lives on the
capability row as `{ "root": "/var/lib/winch/workspaces" }`, not in the process
environment. The host that owns the database writes it, always with an absolute
path:

```sh
winch capability set workspace --config '{"root": "/var/lib/winch/workspaces"}'
winch capability set workspace --disabled        # drain live layers
winch capability list
```

- Unset or empty means `<db dir>/workspaces` — with the default store,
  `~/.winch/workspaces`. A temp DB kept by a test keeps its workspaces with it.
- Validated before it is stored: an unknown key, an empty root or a relative
  path is refused, so a typo cannot silently fall back to the default. Legacy
  rows are still read tolerantly; the next `set` rewrites them through the
  check.
- Read when a layer is created, so the next layer picks a new root up without a
  restart; a written `path` is never relocated.
- `winch capability set` is the only writer; the tool and HTTP surfaces read.
  Code holds the same call: `store.capability.set(name, { enabled, config })`.
- `since` in the read is when the layer last changed state, so a long-draining
  layer is visible without diffing timestamps by hand. Draining has no deadline
  on purpose: its directory may be a running session's working tree, and the
  item closing is what releases it.

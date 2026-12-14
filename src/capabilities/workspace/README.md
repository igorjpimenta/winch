# `workspace`

A capability that gives every task a directory winch owns, so a receiver has a
stable working tree for the whole task. It applies to tasks only: stories and
epics are never offered it.

| setting | default | meaning |
|---|---|---|
| `root` | `<db dir>/workspaces` | parent of the per-task directories; absolute, validated on write |
| `retentionMs` | `0` | how long a closed task's directory survives before the sweep deletes it |

| column | meaning |
|---|---|
| `item_id` | the task; primary key, one row per task, cascades from `items` |
| `path` | absolute directory, derived as `<root>/<item_id>` |
| `state` | `active` or `draining` |
| `created_at`, `updated_at` | row timestamps; `updated_at` is reported as `since` |

```mermaid
flowchart TD
  S["task created, or first wake"] --> E{"capability enabled?"}
  E -->|no| N["no layer; the wake names no capability"]
  E -->|yes| H{"row exists?"}
  H -->|yes| M["mkdir row.path, keep state"]
  H -->|no| C["root = config.root, else db-dir/workspaces"]
  C --> D["mkdir root/item_id, insert row: active"]
```

## How a task gets its directory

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

## Draining and close

Switching the capability off moves every `active` row to `draining` in the same
transaction as the toggle. A running receiver keeps its directory; no new row
is created and nothing is deleted. Switching it on promotes `draining` back to
`active` in place, and never invents a row for an item that had none.

Draining has no deadline on purpose: the directory may be a running session's
working tree, and the item closing is what releases it. `since` in the read is
when the layer last changed state, so a long drain is visible without diffing
timestamps by hand.

After the item closes, the next dispatch sweep drops the row and the directory
together; the `workspace.removed` event keeps the path for audit. `retentionMs`
delays the sweep by that long after the item's `closed_at`, so a finished
task's files survive a review window. Unset or `0` means the next sweep. The
sweep deletes; it never archives — point the root at storage with its own
retention if the files must outlive the item.

## The root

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

## The MCP surface

Same contract as every capability — declared in `backlog_plan`/`backlog_append`,
enforced at `backlog_assign`, read through `backlog_capability_read` and the
item's `capabilities_declared` / `capabilities_missing`
([docs/capabilities.md](../../../docs/capabilities.md)). What is specific to
`workspace`:

- **Nothing to run.** The directory is created with the task, so a declaration
  is satisfied as soon as the row exists. It is `unmet` only as `off` (the
  toggle) or `unbound`: a task created while the capability was off has no row
  until a claim, a wake, or `winch capability provision workspace --item ID`
  creates one.
- **Dependents inherit the gate.** `repo` declares `requires: ["workspace"]`,
  so with the directory off a `repo` declaration is `unmet: "requires"` even
  when a worktree exists on disk.
- **Its data block** is `state`, `path`, `since`, `exists`; the wake carries the
  name only, and an adapter fetches `GET /capabilities/workspace?item=ID`.

## Reading it

The wake payload names the capability, never its data. A receiver reads the
item's half through `backlog_capability_read` or
`GET /capabilities/workspace?item=TASK-…`, and gets:

```json
{ "name": "workspace", "itemId": "TASK-…", "enabled": true,
  "data": { "state": "active", "path": "/…/TASK-…", "since": 1796961805987, "exists": true } }
```

`exists` reports whether the directory is currently on disk without creating or
repairing it; a receiver that needs it repaired asks for a claim or a wake,
which call `ensure`. `path` is unique across the layer table, and ids are
sanitized before they become a path segment, so a delete target is always
inside the root.

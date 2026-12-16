# Capabilities

A capability is one toggle in the `capabilities` table plus the per-item data it
owns in its own table. The shared contract — registry, layer lifecycle,
declaration, reads — lives in [`src/capabilities/README.md`](README.md).
This file is the build procedure and the invariants behind it.

## Layout

| path | holds |
|---|---|
| `src/capabilities/<name>/index.js` | `meta` and the layer's entry point |
| `src/capabilities/<name>/<concern>.js` | one concern of the layer behind its own factory |
| `src/capabilities/<name>/actions.js` | one `actions[verb]` handler per `meta.verbs` entry |
| `src/capabilities/<name>/README.md` | the page, in the nine sections below |
| `src/capabilities/index.js` | `CAPABILITIES`, the registry, the generic reads |
| `src/capabilities/README.md` | the shared capability contract |
| `src/capabilities/profiles.js` | public surface for fixed YAML profiles |
| `src/capabilities/profiles/README.md` | profiles and token contract: YAML shapes, constraints, reload, recovery |
| `src/capabilities/profiles/` | profile implementation: `common.js` paths/errors/values, `yaml.js` parsing and diagnostics, `constraints.js` arg constraints, `tools.js` tool/verb grant compilation, `compile.js` root/extends/compile orchestration, `lifecycle.js` last-good/rejected lifecycle and watcher |
| `src/capabilities/access.js` | per-request single-profile scope, visibility and constraint checks |
| `src/store/capabilities.js` | toggles, settings, `provision` |
| `src/store/items.js` | the creation hook, inside the item's transaction |
| `src/store/schema.js` | the layer table, plus any shared table the capability keeps |
| `.migrations/` | one schema change; while unreleased, edit the open file |
| `test/unit/src/capabilities/<name>/index.test.js` | the capability's own tests |
| `test/e2e/capabilities/<name>/` | the same capability through real processes: CLI, git, disk |

A module may split when `index.js` stops reading as one layer: `repo` keeps
`meta` and the wiring in `index.js`, and gives each concern its own factory —
`settings.js` (config, root, `validate`), `scope.js` (task selection, workspace
ownership), `remotes.js` (registration and listing), `bind.js`,
`checkout.js` (checkout and its remote probe), `reads.js`, `maintenance.js`
(lifecycle, close sweep, prune) — beside the subprocess surface in `git.js`,
identity in `remote.js` and the rewrite in `adoption.js`. `workspace` splits the
same way: `settings.js`, `reads.js`, `lifecycle.js`. A concern module takes what
it needs as factory arguments and returns its functions; the split follows a
seam in the code, never a line count.

## The module contract

| export | required | what reads it |
|---|---|---|
| `meta` | yes | the registry, every read, the plan validator, `capability_list` |
| `validate(config)` | when it has settings | `store.capability.set`, before the row is written |
| `drain({ at })`, `promote({ at })` | yes | the toggle, inside its transaction |
| `read(itemId)` | yes, even without a layer | `capability_read`; return `{}` if there is nothing to report |
| `actions` | when `meta.verbs` is non-empty | `capability_bind` / `_prepare` / `_admin` / `_read`; one handler per declared verb, returning the verb's value and throwing a `<name>:` refusal sentence |
| `provision(itemId)` | optional | `capability provision`; omit it and the verb refuses with "no provision step" |
| `closedActive(limit)`, `drop(itemId)` | when it has a layer | the close sweep |

`meta` fields:

| field | meaning |
|---|---|
| `name` | must equal the folder and the `CAPABILITIES` key |
| `kinds` | the item kinds that accept it (`["task"]`); anything else refuses the declaration |
| `layer` | the table holding one row per item, absent for a capability with no per-item data |
| `itemKey` | how the row is reached from an item: `{ column }` when the layer has the key, `{ column, via }` when it hangs off a table that does |
| `requires` | capability names that must be on for this one to mean anything |
| `liveStates` | states still announced on the item (default `active`, `draining`) |
| `satisfiedStates` | states that count as usable; defaults to `liveStates` |
| `lazy` | the layer is created by its own verb, so the name is not announced before a row exists |
| `summary`, `satisfiedBy` | the two sentences a planner reads from `capability_list`; `satisfiedBy` names the MCP tool+verb, not the CLI |
| `verbs` | `{ [verb]: { class, network, summary, args } }`; `class` routes to the capability tool, `args` is the JSON Schema both the validator and `capability_describe` read |

`itemKey.via` names a table with its own `item_id`; the generic read resolves
`<column> IN (SELECT id FROM <via> WHERE item_id = ?)`. A layer that hangs off
the workspace sets `{ column: "workspace_id", via: "workspaces" }`.

## The layer table

- Its own `id` text primary key. A composite key belongs on a join table like
  `item_capabilities`, not on a layer.
- `state` — `NOT NULL`, with a `CHECK` listing exactly the states `meta`
  declares. The generic read filters `state IN (…)`, so a layer without it is
  invisible to satisfaction and to the close sweep.
- One row per owner: `unique(item_id)` for an item-owned layer,
  `unique(workspace_id)` when the resource belongs to the directory.
- A foreign key to whatever owns the row, `onDelete: "cascade"`. A shared table
  the layer points at is `restrict` on delete and `cascade` on update, so an
  identity can move under a live worktree.
- One row per resource: a unique index on `path`, and on any other column two
  rows must not share.

## States are not a boolean

Three separate facts, in this order:

| fact | source | answer when false |
|---|---|---|
| the deployment wants it | the toggle | `unmet: "off"` |
| the item can still use it | `liveStates` | the name disappears from the item |
| the item can use it now | `satisfiedStates` | `unmet: "unbound"` — the verb has not run |

A row can be announced and unusable; that is what `satisfiedStates` is for. A
`lazy` layer is not announced at all until its own verb writes a row.

## Every write path

A layer must exist before its name is announced. Register the hook wherever that
can happen:

| place | call |
|---|---|
| item create | `apis.<name>.create` inside the insert transaction, so a rollback leaves no directory |
| claim | `ensure` before the CAS, so a claimed task is never missing what it was told it has |
| wake delivery | `ensure` before the HTTP post, so the receiver is not sent to a directory that is not there |
| recover | `ensure` before rows are handed back to a consumer |

`ensure` is idempotent, recreates a resource the row already names, never changes
`state`, and reports nothing when the capability is off — a wake must not
resurrect a capability that is disabled, and a read must never provision.

## Toggles and dependencies

- A missing `capabilities` row means on. Insert a row only to ship the
  capability off or to carry settings.
- `requires` is enforced in three places: enabling a dependent whose dependency
  is off is refused, disabling a dependency that still has dependent rows is
  refused, and `enabled()` reports the dependent as off whenever the dependency
  is.
- Disabling drains every live row and enabling promotes them back in the
  toggle's own transaction. Neither deletes anything.
- The close sweep sorts capabilities by `requires.length` so dependents run
  first, then calls `closedActive(limit)` and `drop(itemId)`. `closedActive`
  must return rows whose `id` is the **item** id — the sweep knows the
  interface, not the table.

## Adding one

1. Folder with `index.js` and `README.md`.
2. `meta`, then the layer table in `src/store/schema.js` and its migration. While the
   migration is unreleased, edit the open file and regenerate its snapshot; a
   second file is only for a migration that has shipped.
3. `CAPABILITIES` entry and the registry wiring in `createCapabilityRegistry`,
   constructing the module with its `requires` layer.
4. The creation hooks above, wherever the layer must exist before announcement.
5. Declarations need no new code: `validateDeclarations` and the assign gate
   read `meta.kinds` and `meta.layer`.
6. A row in the "Available capabilities" table of `README.md`.
7. A README in the nine sections, linking the shared contract instead of
   restating it.
8. Tests: the layer's own behaviour, the toggle, the close sweep, and the read
   contract — with the real resource where there is one (`repo` runs actual bare
   repositories, not stubs).

## The page

`README.md` answers, in this order: promise · At a glance · Lifecycle ·
Settings · Surfaces · Reading it · Failures · Boundaries · In the code.
`README.md#the-capability-page` states what each slot holds. Keep a
mapping in a table and a sequence or state machine in Mermaid; prose introduces,
it does not carry the facts.

## Repo rules that apply here

- Comments state what the code cannot: an invariant a future edit could break, a
  hazard, an on-disk or on-wire shape. Inventory of exports, file purpose and
  history belong in the commit message or this file.
- Every table gets its own `id`; `item_capabilities` is the composite-key
  exception, because it *is* the pair.
- Commit messages carry the why, the PR body the shape. No attribution trailers.

# Capabilities

A capability is one toggle in the `capabilities` table plus the per-item data it
owns in its own layer table. The shared contract — registry, layer lifecycle,
declaration, reads — lives in [`README.md`](README.md). This file is the build
procedure and the invariants behind it.

Facts are split on purpose:

- `capability.json` — declarative facts, loaded and validated by the registry at
  load. The folder name **is** the capability name; `capability.json` has no
  `name` field, and an unknown key or wrong type refuses load.
- `index.js` — behavior and code facts: the layer table, state vocabulary, verb
  schemas and layer factory. These are exports, not manifest fields.
- `src/capabilities/index.js` — static wiring. Nothing discovers folders
  automatically: adding a capability edits imports, the `CAPABILITIES` map and
  `createCapabilityRegistry`. The loader cross-check test verifies every folder
  has a `capability.json`, a `CAPABILITIES` entry and the required exports.

## Layout

| path | holds |
|---|---|
| `src/capabilities/<name>/capability.json` | declarative facts validated by `loadCapabilityFacts` |
| `src/capabilities/<name>/index.js` | `layer`, `states`, `satisfied`, `itemKey`, `verbs`, actions and the layer factory |
| `src/capabilities/<name>/<concern>.js` | one concern of the layer behind its own factory |
| `src/capabilities/<name>/actions.js` | one `actions[verb]` handler per `verbs` entry |
| `src/capabilities/<name>/cli.js` | the capability's own `winch capability <name>` namespace, when it has one |
| `src/capabilities/<name>/README.md` | the capability page, in the nine sections below |
| `src/capabilities/index.js` | `CAPABILITIES`, fact loading, the registry and the generic reads |
| `src/capabilities/README.md` | the shared capability contract |
| `src/store/capabilities.js` | toggles, settings, `provision` |
| `src/store/items.js` | the creation hook, inside the item's transaction |
| `src/store/schema.js` | the layer table, plus any shared table the capability keeps |
| `.migrations/` | one schema change; while unreleased, edit the open file |
| `test/unit/src/capabilities/<name>/index.test.js` | the capability's own tests |
| `test/e2e/capabilities/<name>.test.js` | the same capability through real processes: CLI, git, disk, where present |

A module may split when `index.js` stops reading as one layer: `repo` keeps the
exports and wiring in `index.js`, and gives each concern its own factory —
`settings.js` (config, root, `validate`), `scope.js` (task selection, workspace
ownership), `remotes.js` (registration and listing), `bind.js`, `checkout.js`
(checkout and its remote probe), `reads.js`, `maintenance.js` (lifecycle, close
sweep, prune) — beside the subprocess surface in `git.js`, identity in
`remote.js` and the rewrite in `adoption.js`. `workspace` splits the same way:
`settings.js`, `reads.js`, `lifecycle.js`. A concern module takes what it needs
as factory arguments and returns its functions; the split follows a seam in the
code, never a line count.

## Declarative facts: `capability.json`

`loadCapabilityFacts(dir, name)` reads the manifest and refuses unknown fields
and malformed values. Known keys:

| key | required | meaning |
|---|---|---|
| `kinds` | yes | item kinds that accept the capability (`["task"]`); anything else refuses declaration |
| `requires` | no | capability names that must be enabled for this one to mean anything |
| `engines` | no | `{ bin: spec }` external-binary floors probed by the enable preflight (`">=2.20.0"`, or `"*"` for presence only) |
| `lazy` | no | `true` when the layer is created by the capability's own verb, so the name is not announced before a row exists |
| `summary` | no | one-line promise shown by `capability_list` |
| `satisfiedBy` | no | the MCP tool+verb or creation moment that satisfies a declaration; names the surface, not the CLI |

Do not put `name`, `layer`, `itemKey`, `states`, `satisfied` or `verbs` in
`capability.json`; those live on the module.

## Code facts: `index.js` exports

| export | shape | what reads it |
|---|---|---|
| `layer` | table name string | generic state queries, the toggle's dependent-row check, the close sweep |
| `states` | string list | every state the layer can hold; `meta.liveStates` copies it |
| `satisfied` | subset of `states` | states that count as usable; `meta.satisfiedStates` copies it |
| `itemKey` | `{ column }` or `{ column, via }` | how the layer row is reached from an item |
| `verbs` | `{ [verb]: { class, network, summary, args, risk? } }` | capability tool dispatch, argument validation, `capability_describe`, and ask-approval risk classification (`risk`: `{ humanReview, when?, unless?, flags?, flagArgs? }`; unannotated fails safe to human review) |
| `actions` | `{ [verb]: handler }` | one handler per declared verb; returns the verb value and throws a `<name>:` refusal |
| `create<Name>Layer(...)` | factory function | builds the layer API; `createCapabilityRegistry` calls it with core dependencies |

`create<Name>Layer` returns the layer API consumed by the registry and store:

| method | when | what it does |
|---|---|---|
| `validate(config)` | when it has settings | called before the capability row is written; refuses invalid settings with `<name>:` |
| `drain({ at })`, `promote({ at })` | yes | toggle off/on, inside the toggle's transaction |
| `read(itemId)` | yes, even without a layer | returns the item's `data` block (`{}` when there is nothing to report) |
| `provision(itemId)` | optional | `capability provision`; omit or throw a clear `<name>:` refusal when another verb does the work |
| `closedActive(limit)`, `drop(itemId)` | when it has a layer | the close sweep; `closedActive` returns item ids |
| `ensure(itemId)` | when a wake/claim must materialize the layer | idempotent; never changes `state`, never provisions while the capability is off |

`capabilityMeta(dir, name, module)` synthesizes the registry `meta` from
`capability.json` facts plus `module.states` → `meta.liveStates`,
`module.satisfied` → `meta.satisfiedStates`, and `module.verbs` →
`meta.verbs`. There is no `meta.name` field; the folder key and `CAPABILITIES`
key are the identity. Plugin extensions clone this meta and may append verbs,
actions and reads; they never add a new capability.

## The layer table

- Its own `id` text primary key. A composite key belongs on a join table like
  `item_capabilities`, not on a layer.
- `state` — `NOT NULL`, with a `CHECK` listing exactly the states `module.states`
  declares. The generic read filters by `state IN (…)`; a layer without it is
  invisible to satisfaction and the close sweep.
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
| the item can still use it | `meta.liveStates` (from `states`) | the name disappears from the item |
| the item can use it now | `meta.satisfiedStates` (from `satisfied`) | `unmet: "unbound"` — the verb has not run |

A row can be announced and unusable; that is what `satisfied` is for. A `lazy`
layer is not announced at all until its own verb writes a row.

## Every write path

A layer must exist before its name is announced. Register the hook wherever
that can happen:

| place | call |
|---|---|
| item create | `apis.<name>.create` inside the insert transaction, so a rollback leaves no directory |
| claim | `ensure` before the CAS, so a claimed task is never missing what it was told it has |
| wake delivery | `ensure` before the HTTP post, so the receiver is not sent to a directory that is not there |
| recover | `ensure` before rows are handed back to a consumer |

`ensure` is idempotent, recreates a resource the row already names, never
changes `state`, and reports nothing when the capability is off — a wake must
not resurrect a capability that is disabled, and a read must never provision.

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

## Adding or changing one

1. Folder with `capability.json`, `index.js` and `README.md`.
2. Put declarative facts (`kinds`, `requires`, `engines`, `lazy`, `summary`,
   `satisfiedBy`) in `capability.json`. Export `layer`, `states`, `satisfied`,
   `itemKey`, `verbs` and `actions` from the module; export the layer factory
   when it has runtime state or tables.
3. Add the layer table in `src/store/schema.js` and its migration. While the
   migration is unreleased, edit the open file and regenerate its snapshot; a
   second file is only for a migration that has shipped.
4. Wire it statically in `src/capabilities/index.js`: import the module, add the
   `CAPABILITIES` entry (`capabilityMeta(...)`), and add the runtime construction
   in `createCapabilityRegistry` with its layer factory and `layer`, `itemKey`,
   `meta`, `actions` and `reads`. `src/store/capabilities.js` needs no
   capability-specific code; it reads the registry contract generically.
5. Add the creation hooks above wherever the layer must exist before
   announcement.
6. Declarations need no new code: `validateDeclarations` and the assign gate
   read `meta.kinds`; the layer is the module's `layer` export.
7. Add a row to the "Available capabilities" table in
   `src/capabilities/README.md`.
8. A README in the nine sections, linking the shared contract instead of
   restating it.
9. Tests: the layer's own behaviour, the toggle, the close sweep, and the read
   contract — with the real resource where there is one (`repo` runs actual bare
   repositories, not stubs). The cross-check in
   `test/unit/src/capabilities/index.test.js` must pass for every folder.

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

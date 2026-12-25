# Capabilities

A capability is something a deployment has turned on that gives items
something extra: a directory, an endpoint, a runner. Winch keeps two things
apart:

- the **registry** (`capabilities`) — one toggle and its settings per
  capability this deployment has touched;
- the **layer** — the per-item data the capability owns, in its own table.

Optional plugins extend existing capabilities through a separate layer; the
plugin host contract, manifest and `winch doctor` live in
[Server plugins](../../plugins/server/README.md).

## Available capabilities

The manifest in each folder is the source of truth for kinds, layer table,
requires and engines; the folders' own READMEs carry what each adds and how:

| capability | mechanics |
|---|---|
| `workspace` | [workspace](workspace/README.md) |
| `repo` | [repo](repo/README.md) |

Each capability's mechanics live beside its module, in
`src/capabilities/<name>/README.md`. This page covers only what is common to
all of them: the registry, the layer lifecycle, the item contract and the read
surfaces.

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

## Dependencies

A capability can declare `requires` — the names that must be on for it to mean
anything. The registry checks it in three places and never cascades: enabling a
dependent while a dependency is off is refused, disabling a dependency while a
dependent is on is refused, and `enabled()` reports the dependent as off
whenever the dependency is. A capability whose resource lives inside another's
declares that dependency rather than duplicating the resource.

## Capabilities are code

Each capability is a folder under `src/capabilities/` — `capability.json`
holding its declarative facts, `index.js` as the entry point (its `verbs`,
the layer table it owns, and the layer split into concern modules when one
layer stops reading as one), and `README.md` for its mechanics. The manifest
declares, and the registry refuses a typo or an unknown field at load:

- `kinds` (the item kinds it applies to), `requires` (the capability names
  that must be on for it to mean anything), and `engines` (the external
  binaries it shells out to, engines-style as `{ bin: spec }` — a version
  floor like `">=2.20.0"`; `"*"` is presence-only — probed by the enable
  preflight);
- `lazy` when the layer is created by the capability's own verb rather than
  with the item;
- `summary` and `satisfiedBy` — the one-line promise a planner reads and the
  tool+verb that keeps it.

`index.js` declares:

- `verbs` (the capability's declared verb table: `class`, `network`,
  `summary`, the JSON Schema for `args`, and `risk` metadata read by the ask
  approval risk gate: `{ humanReview, when?, unless?, flags?, flagArgs? }`
  where `when`/`unless` are `{ arg, equals }` conditions over verb arguments;
  an unannotated verb fails safe to human review);
- `layer` and `itemKey` — the per-item table it owns and how a row is
  reached from an item; the migrations and the layer's own queries state the
  same table, so the name lives beside the code that owns it, not in the
  manifest;
- `states` and `satisfied` — the vocabulary the layer's rows can hold and
  the subset a satisfied declaration requires: live means every state the
  layer can hold, and the subset is the layer's own call (a worktree is
  satisfied by `ready`; a task directory stays satisfied through `draining`).
- `actions` — one handler per declared verb; the capability owns what its
  verbs mean, while the tool layer owns class/toggle/ownership gates, argument
  validation and the result envelope;
- `validate(config)` — refuses settings the capability cannot honor, called
  before the row is written;
- its layer API when it has one (`create`, `ensure`, `provision`, `read`,
  `drop`, …);
- the helpers its consumers call.

`src/capabilities/index.js` maps the modules, builds the registry instance and
derives an item's capability list. `src/store/capabilities.js` stores the
toggles and is the single choke point: `get`, `enabled`, `names`, `set`,
`list`, `read`, `provision`.

Adding a capability is a folder with its `capability.json`, `index.js` and
`README.md`, a `CAPABILITIES` entry and runtime construction in
`src/capabilities/index.js`, a layer table and its migration if it owns per-item
data, and a `capabilities` row only when it must ship off — a missing row reads
as on. It also needs its creation hooks where the layer must exist before it is
announced — the places an item is created, claimed or delivered a wake. Wiring
is static, not discovered from folders: `CAPABILITIES` and
`createCapabilityRegistry` must name the module explicitly, and the loader
cross-check test in `test/unit/src/capabilities/index.test.js` verifies every
folder is wired with its required exports. The generic store registry needs no
capability-specific change: `set()` drains or promotes whatever layer the module
exposes. `src/capabilities/AGENTS.md` carries the build procedure and the
invariants behind it.

## The capability page

Every `src/capabilities/<name>/README.md` answers the same questions in the same
order, so two capabilities can be read side by side:

| section | answers | shape |
|---|---|---|
| promise, under the title | what a task gets | one sentence |
| At a glance | which kinds, which tables, what it requires, what satisfies it, whether it touches the network | key/value table |
| Lifecycle | the states a layer moves through and what moves them | `stateDiagram-v2`, plus a table of moments |
| Settings | keys, defaults, what is refused | table |
| Surfaces | every way to reach it — CLI, MCP tool, HTTP — and what each one does | table with `access` and `network` columns |
| Reading it | the `data` block a receiver gets | JSON, field table, surfaces |
| Failures | symptom, cause, what to do | table |
| Boundaries | what the capability does not do | bullets |
| In the code | which file holds what | table |

Two rules keep the pages comparable: the shared contract — registry, layers,
declaration, reads — is linked from here rather than explained again, and
anything that is a mapping is a table while anything that is a sequence or a
state machine is Mermaid. A capability page lists only the calls it adds or
specializes; the meaning of a gate or a read lives in one place. Prose
introduces a section; it does not carry the facts.

## Layers

A layer is one row per item, reachable from it through the key the capability
declares — a column on the layer, or a table to join through when the row hangs
off something the item owns. Either way the row cascades from what owns it, and
the generic read (`capabilities`, satisfaction, the close sweep) asks the
capability how to reach the row rather than assuming a column. The mechanic is
the same for every capability:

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
  Cleanup is a sweep off the dispatch tick, never part of the status write, and
  it runs dependents first, so nothing is released before the resource that
  depends on it.
- A capability may keep a table that is not a layer — shared state, outliving
  the items that point at it and pruned by the capability's own verb. A layer
  is still one row per item.
- Nothing about a layer is stored on `items`; it reaches the item read already
  derived.

## Item contract

Every item read carries all four:

- `tags` — the requirements recorded in `item_tags`; independent of any
  capability.
- `capabilities` — the enabled registry names that apply to the item's kind,
  plus any live layer. A draining layer stays listed so a resumed session keeps
  what it already has; a name no module implements is never listed. None of
  these is a column on `items`.
- `capabilities_declared` — what the record says the work needs, from
  `item_capabilities`.
- `capabilities_missing` — declarations with no satisfied layer, each with a
  `reason`: `off` (the toggle), `requires` (a dependency is off), `unbound`
  (the capability's own verb has not run) or `unknown` (no module by that name).

## Declaring a need

A plan says what the work needs, not only what it touches: a story or task
takes `capabilities` in `backlog_plan` and `backlog_append`, written to
`item_capabilities`. A story's list is the default for its tasks, exactly like
tags.

Declaring is not allocating. Nothing is created at plan time; the capability's
own verb satisfies the row later. Readiness is the gate: `backlog_assign`
refuses to move a task to `ready` while a declared capability is `off`, missing
a `requires`, or `unbound`, and the error names the capability and its
`satisfiedBy` verb. A plan that declares a
capability this deployment cannot serve still lands, with
`warning.code: "capability_unmet"`; an unknown name is refused before anything
is written.

`backlog_capability_list` is the list to declare from: each row carries
`summary` (what the capability adds), `appliesTo` (which kinds accept it),
`satisfiedBy` (how a declaration is met) and `engines` (each declared binary
with its live state, so a vanished tool is visible before a verb runs).

## Reading a capability

The wake payload names capabilities, never their data: a task with a layer gets
`"capabilities": ["workspace"]` and no path. A receiver reads one capability
with either surface and lists the registry with either of the other two:

- `backlog_capability_read({ name: "workspace", itemId })`
- `GET /capabilities/workspace?item=TASK-…`
- `backlog_capability_list()`
- `GET /capabilities`

The read returns the item's half in `data`, plus whether the item declares the
capability and whether a layer satisfies it:

```json
{ "name": "<capability>", "itemId": "TASK-…", "declared": false, "applies": true,
  "enabled": true, "satisfied": true, "data": { "…": "…" } }
```

`unmet` appears only when the capability is declared and not satisfied, naming
the reason. Each capability documents the fields it puts in `data`; the shape
above is the only part that is common.

```mermaid
flowchart LR
  W["wake names the capability"] --> R["read(name, item)"]
  R --> K{"name is a module?"}
  K -->|no| X["not_found: a typo is not a state"]
  K -->|yes| G{"applies to this kind?"}
  G -->|no| F["enabled: false, data: {}"]
  G -->|yes| L{layer row?}
  L -->|yes| P["data: the capability's fields"]
  L -->|no| Z["data: the fields, unset"]
```

`data` is `{}` for an item the capability does not apply to, and its fields are
`null` (or `false`, for `exists`) when the item has no layer. A capability
without a layer reports `{}` and its data lives in its own read. Unknown
capability names answer `not_found`, the same way an unknown item does. All
reads are side-effect free: a read never creates a directory or a row, so
polling one can never provision.

The list surfaces return what the capability is for as well as its toggle —
`[{ "name": "workspace", "enabled": true, "appliesTo": ["task"], "verbs": 1,
"summary": "…", "satisfiedBy": "…" }]`. Settings remain operator state and are
not exposed over MCP or HTTP.

## Acting on a capability

Every capability verb is declared once in `meta.verbs` and reached through one
of four generic MCP tools, so a new capability adds no tool definition:

| tool | admits | `repo` today | `workspace` today |
|---|---|---|---|
| `backlog_capability_read` | class `read` | default envelope; verbs `read`, `list`, `check` (`check` is network, still read) | default envelope |
| `backlog_capability_describe` | introspection | verbs list, or one verb's `args` JSON Schema | same |
| `backlog_capability_bind` | class `bind` | `bind` with a registered remote key only | none |
| `backlog_capability_prepare` | class `prepare` (network) | `checkout` (GitHub plugin adds `create`, `push`, `pr_open`, `sync`) | `provision` |
| `backlog_capability_admin` | class `admin` | `prune`, `remote_add` | none |

Every capability call passes the same gates in order. The first refusal stops
the call before the capability's action handler runs:

1. **Verb and class** — the declared verb must exist and belong to the calling
   tool's class (`backlog_capability_admin` also admits `bind`).
2. **Toggle** — the capability must be enabled, or the call is refused with
   `capability is off`.
3. **Ownership** — item-scoped verbs (`read`/`bind`/`prepare`) require an
   `itemId`, and that item must be assigned to the caller. Admin operations are
   not item-scoped.
4. **Arguments** — the payload must match the verb's schema from
   `backlog_capability_describe`: no unknown keys, and all required fields,
   types, and enum values satisfied.

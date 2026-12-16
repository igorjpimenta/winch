# Capabilities

A capability is something a deployment has turned on that gives items
something extra: a directory, an endpoint, a runner. Winch keeps two things
apart:

- the **registry** (`capabilities`) — one toggle and its settings per
  capability this deployment has touched;
- the **layer** — the per-item data the capability owns, in its own table.

## Available capabilities

| capability | applies to | adds | layer table | config | mechanics |
|---|---|---|---|---|---|
| `workspace` | tasks | a directory winch owns per task; a receiver runs the session in it | `workspaces` | `root`, `retentionMs` | [workspace](../src/capabilities/workspace/README.md) |
| `repo` | tasks | a worktree of a bound repository, inside that directory; one shared clone per repository | `repo_checkouts` (+ `repos`) | `repoRoot` | [repo](../src/capabilities/repo/README.md) |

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

Each capability is a folder under `src/capabilities/` — `index.js` as the
entry point (its `meta`, and the layer split into concern modules when one
layer stops reading as one), `README.md` for its mechanics — and declares:

- `meta` — its name, the item kinds it applies to, the layer table if it has
  one and how that row is reached from an item (`itemKey`), its `liveStates`
  (the layer rows still worth announcing), its `requires`, plus `summary` and
  `satisfiedBy` — the one-line promise a planner reads and the tool+verb that
  keeps it — `verbs` (the capability's declared verb table: `class`, `network`,
  `summary`, and the JSON Schema for `args`), and `satisfiedStates` when a row
  can be announced without being usable;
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

Adding a capability is a folder with its `index.js` and `README.md`, a
`CAPABILITIES` entry, a layer table and its migration if it owns per-item data,
and a `capabilities` row only when it must ship off — a missing row reads as on.
It also needs its creation hooks where the layer must exist before it is
announced — the places an item is created, claimed or delivered a wake. The
registry needs no change: `set()` drains or promotes whatever layer the module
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
`summary` (what the capability adds), `appliesTo` (which kinds accept it) and
`satisfiedBy` (how a declaration is met).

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
| `backlog_capability_prepare` | class `prepare` (network) | `checkout` | `provision` |
| `backlog_capability_admin` | class `admin` | `prune`, `remote_add` | none |

Every call runs the same gate order: tool visibility under the request's
profile, declared verb and class match the tool, capability/verb and argument
policy, the deployment toggle (`capability is off`), ownership for item-scoped
verbs (`read`/`bind`/`prepare` need the item assigned to the caller unless the
profile sets `bypassOwnership: true` or the request has full access), then
argument validation against the same schema `describe` returns.

## Profiles and tokens

Profiles live in one fixed file at `~/.winch/profiles.yaml` — no alternate path,
no env override, and no profiles ship by default. A profile grants compiled tool
entries; a token resolves to exactly one profile, so a call is allowed only when
that resolved profile grants the tool and capability/verb and satisfies its
constraints.

```yaml
profiles:
  planner:
    tools:
      backlog_get: {}
      backlog_plan:
        allow: [epic, stories]
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list:
            allow: [itemId, epicId, storyId]

  worker:
    tools:
      backlog_accept_*: {}
      backlog_claim: {}
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]

  operator:
    extends: worker
    bypassOwnership: true
    tools:
      backlog_capability_admin:
        repo:
          '*': {}
```

- `tools` keys are exact tool names or globs (`backlog_accept_*`). Exact keys
  beat wildcards; the most-specific literal wins; unmatched patterns and
  ambiguous ties are load errors. A wildcard matching both direct and
  capability tools must use `{}`.
- Direct tools take a top-level constraint object (`{}` = unrestricted).
  Verb-dispatch tools take `capability → verb → constraint`; an empty capability
  entry (`workspace: {}`, `repo: {}`) grants only the default read envelope, and
  an empty exact tool body (`backlog_capability_read: {}`) grants nothing.
  Verbs must be admitted by the tool's class (`read`, `bind`, `prepare`, or
  `admin`, where admin also admits literal `bind`); `'*'` expands only admitted
  verbs and must match at least one.
- Constraint keys are `allow`, `deny`, `allowValues`, `denyValues`. `allow` and
  `deny` name top-level schema properties; every required arg must be in
  `allow`; unknown arg keys are load errors. `allowValues` and `denyValues` map
  an arg key to JSON values checked by deep equality when the arg is present
  (omission stays valid; schema owns requiredness and types). Deny wins over
  allow and value maps with a logged warning and an idempotent YAML comment
  appended beside the file. Denied args still reject if they match a
  `denyValues` value; conflicting entries are dropped from the allowing side.
- `extends: NAME` names one baseline in the same file. Inheritance is resolved
  before validation; maps deep-merge and child constraint fields replace
  inherited fields individually. Unknown, self, and cyclic parents are load
  errors; baselines are ordinary token-issuable profiles. `bypassOwnership` is
  inherited unless overridden and defaults to `false`.
- Wildcards are expanded at load into an immutable snapshot. `tools/list`
  filters by the request's access and returns `cacheScope: "private"` with the
  original input schemas unchanged.

### Token lifecycle

`WINCH_BEARER` is mandatory in the environment and as
`Authorization: Bearer <WINCH_BEARER>` on every HTTP MCP request; it is the only
authentication gate. Profile tokens are secondary scope credentials sent in
exactly one `X-Winch-Profile-Token` header per request. They live hashed in the
`mcp_tokens` SQLite table (SHA-256 hex; raw secret returned once) and are
managed through the CLI:

```sh
winch mcp token add --profile worker --name laptop
winch mcp token list
winch mcp token revoke MTK-...
```

`add` strictly loads `~/.winch/profiles.yaml` (including inheritance and
conflict warnings), requires exactly one `--profile`, rejects an unknown profile
name, and refreshes `.last-good`. `list` redacts secrets and hashes and includes
revoked rows; `revoke` takes effect on the next request without a restart.

- **No profiles file loaded:** startup warns and starts the watcher. Requests
  with a valid `WINCH_BEARER` have full access (all tools, no constraints,
  ownership bypassed); any `X-Winch-Profile-Token` is ignored for scope with a
  warning. `WINCH_BEARER` is still required.
- **Profiles loaded:** the profile token is mandatory. Missing, malformed,
  duplicate, invalid, or revoked tokens answer `401` and never fall back to full
  access. An active token whose profile disappeared from the current snapshot
  fails closed with `403` and `reason: "profile_not_found"`.
- **Denied `tools/call`:** a hidden registered tool, ungranted
  tool/capability/verb, or failed arg constraint answers HTTP `403` with a
  JSON-RPC error body `code: -32003`, `message: "forbidden"`, and a distinct
  `data.reason`: `profile_not_found`, `tool_not_granted`,
  `capability_not_granted`, `verb_not_granted`, `arg_key_not_allowed`,
  `arg_key_denied`, `arg_value_not_allowed`, or `arg_value_denied`. Admitted
  class/toggle/ownership/schema refusals remain ordinary rejected tool results.
- Request scope is read from the token on every request, not pinned to the MCP
  session. `tools/list` and `tools/call` both require the header on each
  request when profiles are loaded.

### Reload and recovery

The HTTP server watches `~/.winch/profiles.yaml` with a one-second `fs.watchFile`
poll, debounced and content-hash compared; it also catches a file created after
an absent start. Sessions read the current snapshot on each request.

- A valid change resolves inheritance, validates, applies deny-wins warnings
  (appending the YAML comment once), atomically swaps the snapshot, and refreshes
  `~/.winch/profiles.yaml.last-good` with the final accepted bytes. The watcher
  ignores its own warning write because the content hash is unchanged.
- An invalid change renames the active file to
  `profiles.yaml.<UTC-YYYYMMDDTHHMMSSZ>.rejected` (a counter suffix resolves
  same-second collisions), preserves the original body bytes, and appends a
  comment with the timestamp, error, line/column, and fix hint. If `.last-good`
  exists, it is copied back to the fixed path and the current snapshot keeps
  serving; without `.last-good`, a running server keeps its prior snapshot. Each
  later bad write is rejected again.
- Startup and `mcp token add` refuse an invalid active file without `.last-good`.
  With `.last-good`, they reject the bad file, restore it, warn, and proceed.
  An absent active file refuses `mcp token add` even when `.last-good` exists.
- A failed warning-comment append is logged and the resolved policy keeps
  serving; `.last-good` uses the original accepted bytes if the active write did
  not land.

The implementation lives in `src/capabilities/profiles.js` (YAML compile,
lifecycle, watcher), `src/capabilities/access.js` (scope and constraint
evaluation), `src/store/mcp-tokens.js` (hashed token store), and
`src/mcp/http.js` (authentication, per-request access, HTTP 403 denials).

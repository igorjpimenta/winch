# winch — the schema

Generated from the schema the migrations produce, never from a hand-kept model:
a temporary store opens (applying every migration) and the diagram is read back
with `PRAGMA table_info`, `PRAGMA foreign_key_list`, `PRAGMA index_list` and
the `sqlite_master` SQL text.

**21 tables · 28 foreign keys · 51 indexes
(16 unique, 5 partial) · 5 domains.**
The interactive version — click a table to pin its keys, filter by domain —
is [the Pages build](https://igorjpimenta.github.io/winch/schema.html). Both it
and this page are written by `node scripts/er-diagram.mjs`.

Everything hangs off `items`. Delivery hangs off `admission_queue`; a worktree
hangs off the workspace directory that holds it; webhooks hang off a
subscription. No table stores a capability twice.

## The graph

```mermaid
flowchart LR
  admission_attempts -->|admission_id| admission_queue
  admission_queue -->|item_id| items
  artifacts -->|attempt_id| attempts
  artifacts -->|item_id| items
  attempts -->|session_id| work_sessions
  attempts -->|item_id| items
  dispatch_events -->|item_id| items
  dispatch_events -->|admission_id| admission_queue
  item_capabilities -->|item_id| items
  item_edges -->|to_item_id| items
  item_edges -->|from_item_id| items
  item_events -->|session_id| work_sessions
  item_events -->|attempt_id| attempts
  item_events -->|item_id| items
  item_state -->|item_id| items
  item_tags -->|item_id| items
  items -->|parent_id| items
  repo_checkouts -->|repo_id| repos
  repo_checkouts -->|workspace_id| workspaces
  resume_deliveries -->|item_id| items
  usage_events -->|attempt_id| attempts
  usage_events -->|session_id| work_sessions
  usage_events -->|item_id| items
  webhook_deliveries -->|admission_id| admission_queue
  webhook_delivery_attempts -->|delivery_id| webhook_deliveries
  work_sessions -->|parent_session_id| work_sessions
  work_sessions -->|item_id| items
  workspaces -->|item_id| items
```

Mermaid draws what GitHub can render: every table and every foreign key, the
arrow leaving the row that holds the column and pointing at the row it names.
Each domain below repeats the graph around its own tables, listing only the key
columns inside each box — the full column list is in the tables underneath.

## The repo pair, by journey

Two tables serve one capability: one row is the repository, the other is its
assignment to a task's directory — and the verbs are what tells them apart.

| verb | `repos` | `repo_checkouts` | network |
|---|---|---|---|
| `repo remote add` | write | — | no |
| `repo bind` | write if new | write | no |
| `repo checkout` | read, write on fetch | read, write | yes |
| `repo show` · wake | read | read | no |
| close sweep | — | delete | no |
| `repo prune` | delete, when unreferenced | — | no |

The asymmetry is the design: a task's worktree disappears when the task closes,
but the clone it came from survives every task and is deleted only on purpose.
The foreign key says the same thing — `repo_checkouts.workspace_id` cascades,
`repo_checkouts.repo_id` restricts.

## Adopting a path that learned a remote

A repository bound by absolute path is the same repository once its source gains
a network remote. The three possible triggers differ in *who* is allowed to
write:

| trigger | writes inside | verdict |
|---|---|---|
| on `checkout` | an operator verb that already touches the network | **shipped** — zero new commands, and the rewrite happens only when the source really learned a remote |
| on a read (`show`, wake) | a write where the code promises none, plus a git subprocess per wake | rejected — `ensure()` and `drain()` both say a read never provisions |
| on demand (`repo adopt`) | an explicit command | rejected — the row would say `adoptable` until someone runs it, and `origin`/`upstream` is a fork question |

The rewrite is in place: the row's key, its url and the clone's `origin` move
together while every worktree stays where it is, which is why an unpushed
`winch/*` branch survives it. `repos.git_dir` is the stored truth instead of
being recomputed from the key, and `repo_checkouts.repo_id` cascades on update,
so the key can move under the worktree. A refusal — more than one source
remote, no `origin`, an identity that already has a row — leaves the row
exactly as it was.

## The tables

Every column, in the order SQLite holds it.

### Backlog tree

```mermaid
flowchart TD
  items["items<br/>id pk<br/>parent_id fk → items.id"]
  item_state["item_state<br/>item_id pk, fk → items.id"]
  item_tags["item_tags<br/>item_id pk, fk → items.id<br/>tag pk2"]
  item_capabilities["item_capabilities<br/>item_id pk, fk → items.id<br/>name pk2"]
  item_edges["item_edges<br/>from_item_id pk, fk → items.id<br/>to_item_id pk2, fk → items.id<br/>kind pk3"]
  item_events["item_events<br/>id pk<br/>item_id fk → items.id<br/>attempt_id fk → attempts.id<br/>session_id fk → work_sessions.id"]
  items -->|parent_id| items
  item_state -->|item_id| items
  item_tags -->|item_id| items
  item_capabilities -->|item_id| items
  item_edges -->|to_item_id| items
  item_edges -->|from_item_id| items
  item_events -->|item_id| items
```

#### `items`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `kind` | text | no |  | — |
| `parent_id` | text | yes |  | fk → items.id |
| `title` | text | no |  | — |
| `description` | text | yes |  | — |
| `acceptance` | text | yes |  | — |
| `priority` | integer | no | `50` | — |
| `size` | text | yes |  | — |
| `owner_team` | text | yes |  | — |
| `created_by` | text | yes |  | — |
| `execution_kind` | text | no | `manual` | — |
| `execution_args` | text | no | `{}` | — |
| `created_at` | integer | no |  | — |
| `child_key` | text | yes |  | — |
| `visit_seq` | integer | no | `0` | — |

#### `item_state`

| column | type | null | default | key |
|---|---|---|---|---|
| `item_id` | text | no |  | pk |
| `revision` | integer | no | `0` | — |
| `status` | text | no |  | — |
| `state_json` | text | no | `{}` | — |
| `assignee_harness` | text | yes |  | — |
| `assignee_agent` | text | yes |  | — |
| `updated_at` | integer | no |  | — |
| `closed_at` | integer | yes |  | — |
| `deleted_at` | integer | yes |  | — |

#### `item_tags`

| column | type | null | default | key |
|---|---|---|---|---|
| `item_id` | text | no |  | pk |
| `tag` | text | no |  | pk 2 |
| `source` | text | yes |  | — |
| `created_at` | integer | no |  | — |

#### `item_capabilities`

| column | type | null | default | key |
|---|---|---|---|---|
| `item_id` | text | no |  | pk |
| `name` | text | no |  | pk 2 |
| `source` | text | yes |  | — |
| `created_at` | integer | no |  | — |

#### `item_edges`

| column | type | null | default | key |
|---|---|---|---|---|
| `from_item_id` | text | no |  | pk |
| `to_item_id` | text | no |  | pk 2 |
| `kind` | text | no | `depends_on` | pk 3 |
| `created_at` | integer | no |  | — |

#### `item_events`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | integer | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `attempt_id` | text | yes |  | fk → attempts.id |
| `session_id` | text | yes |  | fk → work_sessions.id |
| `from_status` | text | yes |  | — |
| `to_status` | text | no |  | — |
| `kind` | text | yes |  | — |
| `actor` | text | yes |  | — |
| `note` | text | yes |  | — |
| `payload_json` | text | yes |  | — |
| `created_at` | integer | no |  | — |

### Execution

```mermaid
flowchart TD
  work_sessions["work_sessions<br/>id pk<br/>item_id fk → items.id<br/>parent_session_id fk → work_sessions.id"]
  attempts["attempts<br/>id pk<br/>item_id fk → items.id, uq<br/>session_id fk → work_sessions.id"]
  artifacts["artifacts<br/>id pk<br/>item_id fk → items.id<br/>attempt_id fk → attempts.id<br/>uri uq"]
  usage_events["usage_events<br/>id pk<br/>item_id fk → items.id<br/>session_id fk → work_sessions.id<br/>attempt_id fk → attempts.id"]
  work_sessions -->|parent_session_id| work_sessions
  attempts -->|session_id| work_sessions
  artifacts -->|attempt_id| attempts
  usage_events -->|attempt_id| attempts
  usage_events -->|session_id| work_sessions
```

#### `work_sessions`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `harness` | text | no |  | — |
| `agent_id` | text | no |  | — |
| `external_session_id` | text | no |  | — |
| `kind` | text | no | `claim` | — |
| `parent_session_id` | text | yes |  | fk → work_sessions.id |
| `created_at` | integer | no |  | — |
| `ended_at` | integer | yes |  | — |
| `deleted_at` | integer | yes |  | — |

#### `attempts`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `attempt_no` | integer | no |  | — |
| `session_id` | text | no |  | fk → work_sessions.id |
| `status` | text | no |  | — |
| `claimed_at` | integer | no |  | — |
| `heartbeat_at` | integer | yes |  | — |
| `lease_seconds` | integer | no |  | — |
| `ended_at` | integer | yes |  | — |
| `result_json` | text | yes |  | — |
| `error_type` | text | yes |  | — |
| `gate_record_json` | text | yes |  | — |
| `consumer_id` | text | yes |  | — |
| `owner_instance` | text | yes |  | — |
| `lease_epoch` | integer | no | `0` | — |

#### `artifacts`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `attempt_id` | text | yes |  | fk → attempts.id |
| `kind` | text | no |  | — |
| `uri` | text | no |  | uq |
| `sha256` | text | yes |  | — |
| `label` | text | yes |  | — |
| `created_at` | integer | no |  | — |
| `deleted_at` | integer | yes |  | — |

#### `usage_events`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | integer | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `session_id` | text | yes |  | fk → work_sessions.id |
| `attempt_id` | text | yes |  | fk → attempts.id |
| `harness` | text | no |  | — |
| `agent_id` | text | no |  | — |
| `external_session_id` | text | no |  | — |
| `model` | text | yes |  | — |
| `tokens_in` | integer | yes |  | — |
| `tokens_out` | integer | yes |  | — |
| `cache_read` | integer | yes |  | — |
| `cost_usd` | real | yes |  | — |
| `tool_calls` | integer | yes |  | — |
| `source` | text | no | `api` | — |
| `turn_ref` | text | yes |  | — |
| `created_at` | integer | no |  | — |

### Capabilities

```mermaid
flowchart TD
  capabilities["capabilities<br/>name pk"]
  workspaces["workspaces<br/>id pk<br/>item_id fk → items.id, uq<br/>path uq"]
  repo_checkouts["repo_checkouts<br/>id pk<br/>workspace_id fk → workspaces.id, uq<br/>repo_id fk → repos.id<br/>path uq"]
  repos["repos<br/>id pk<br/>git_dir uq"]
  repo_checkouts -->|repo_id| repos
  repo_checkouts -->|workspace_id| workspaces
```

#### `capabilities`

| column | type | null | default | key |
|---|---|---|---|---|
| `name` | text | no |  | pk |
| `enabled` | integer | no | `1` | — |
| `config_json` | text | no | `{}` | — |
| `updated_at` | integer | no |  | — |

#### `workspaces`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `path` | text | no |  | uq |
| `state` | text | no | `active` | — |
| `created_at` | integer | no |  | — |
| `updated_at` | integer | no |  | — |

#### `repo_checkouts`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `workspace_id` | text | no |  | fk → workspaces.id |
| `repo_id` | text | no |  | fk → repos.id |
| `path` | text | no |  | uq |
| `branch` | text | no |  | — |
| `base` | text | no |  | — |
| `state` | text | no | `bound` | — |
| `error` | text | yes |  | — |
| `created_at` | integer | no |  | — |
| `updated_at` | integer | no |  | — |

#### `repos`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `url` | text | no |  | — |
| `git_dir` | text | no |  | uq |
| `state` | text | no | `bound` | — |
| `error` | text | yes |  | — |
| `last_fetch_at` | integer | yes |  | — |
| `created_at` | integer | no |  | — |
| `updated_at` | integer | no |  | — |

### Dispatch

```mermaid
flowchart TD
  admission_queue["admission_queue<br/>id pk<br/>item_id fk → items.id"]
  admission_attempts["admission_attempts<br/>admission_id pk, fk → admission_queue.id, uq<br/>attempt_no pk2"]
  dispatch_events["dispatch_events<br/>id pk<br/>admission_id fk → admission_queue.id<br/>item_id fk → items.id"]
  resume_deliveries["resume_deliveries<br/>id pk<br/>item_id fk → items.id"]
  admission_attempts -->|admission_id| admission_queue
  dispatch_events -->|admission_id| admission_queue
```

#### `admission_queue`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `kind` | text | no |  | — |
| `item_id` | text | no |  | fk → items.id |
| `harness` | text | no |  | — |
| `agent_id` | text | no |  | — |
| `status` | text | no | `queued` | — |
| `event_id` | integer | yes |  | — |
| `created_at` | integer | no |  | — |
| `ended_at` | integer | yes |  | — |

#### `admission_attempts`

| column | type | null | default | key |
|---|---|---|---|---|
| `admission_id` | text | no |  | pk |
| `attempt_no` | integer | no |  | pk 2 |
| `executor_id` | text | yes |  | — |
| `offered_at` | integer | no |  | — |
| `accepted_at` | integer | yes |  | — |
| `ended_at` | integer | yes |  | — |
| `consumer_id` | text | yes |  | — |
| `active_consumer_id` | text | yes |  | — |
| `lease_epoch` | integer | no | `0` | — |
| `lease_until` | integer | yes |  | — |

#### `dispatch_events`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | text | no |  | pk |
| `admission_id` | text | no |  | fk → admission_queue.id |
| `attempt_no` | integer | no |  | — |
| `item_id` | text | no |  | fk → items.id |
| `source_event_id` | integer | yes |  | — |
| `payload_json` | text | no | `{}` | — |
| `created_at` | integer | no |  | — |
| `published_at` | integer | yes |  | — |

#### `resume_deliveries`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | integer | no |  | pk |
| `item_id` | text | no |  | fk → items.id |
| `attempt_no` | integer | yes |  | — |
| `attempt_key` | text | no |  | — |
| `consumer_id` | text | no |  | — |
| `handed_at` | integer | no |  | — |
| `settled_at` | integer | yes |  | — |
| `created_at` | integer | no |  | — |
| `updated_at` | integer | no |  | — |

### Webhooks

```mermaid
flowchart TD
  webhooks["webhooks<br/>topic pk<br/>id pk2"]
  webhook_deliveries["webhook_deliveries<br/>id pk<br/>admission_id fk → admission_queue.id"]
  webhook_delivery_attempts["webhook_delivery_attempts<br/>id pk<br/>delivery_id fk → webhook_deliveries.id"]
  webhook_delivery_attempts -->|delivery_id| webhook_deliveries
```

#### `webhooks`

| column | type | null | default | key |
|---|---|---|---|---|
| `topic` | text | no |  | pk |
| `id` | text | no |  | pk 2 |
| `harness` | text | yes |  | — |
| `executor_id` | text | yes |  | — |
| `url` | text | no |  | — |
| `bearer` | text | no |  | — |
| `timeout_ms` | integer | yes |  | — |
| `created_at` | integer | no |  | — |
| `updated_at` | integer | no |  | — |
| `last_seen_at` | integer | no |  | — |
| `instance_id` | text | yes |  | — |
| `generation` | integer | no | `0` | — |
| `state` | text | no | `active` | — |
| `failure_count` | integer | no | `0` | — |
| `last_error` | text | yes |  | — |
| `disabled_at` | integer | yes |  | — |
| `lease_until` | integer | yes |  | — |
| `managed` | integer | no | `0` | — |

#### `webhook_deliveries`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | integer | no |  | pk |
| `admission_id` | text | no |  | fk → admission_queue.id |
| `attempt_no` | integer | no |  | — |
| `consumer_id` | text | no |  | — |
| `status` | text | no | `pending` | — |
| `attempts` | integer | no | `0` | — |
| `next_at` | integer | no |  | — |
| `last_status` | integer | yes |  | — |
| `last_error` | text | yes |  | — |
| `delivered_at` | integer | yes |  | — |
| `dead_at` | integer | yes |  | — |
| `created_at` | integer | no |  | — |
| `updated_at` | integer | no |  | — |
| `event_id` | text | yes |  | — |
| `settled_at` | integer | yes |  | — |

#### `webhook_delivery_attempts`

| column | type | null | default | key |
|---|---|---|---|---|
| `id` | integer | no |  | pk |
| `delivery_id` | integer | no |  | fk → webhook_deliveries.id |
| `attempt_no` | integer | no |  | — |
| `status` | text | no |  | — |
| `response_status` | integer | yes |  | — |
| `error` | text | yes |  | — |
| `created_at` | integer | no |  | — |

## Foreign keys

| column | references | on delete |
|---|---|---|
| `admission_attempts.admission_id` | `admission_queue.id` | CASCADE |
| `admission_queue.item_id` | `items.id` | CASCADE |
| `artifacts.attempt_id` | `attempts.id` | SET NULL |
| `artifacts.item_id` | `items.id` | CASCADE |
| `attempts.session_id` | `work_sessions.id` | RESTRICT |
| `attempts.item_id` | `items.id` | CASCADE |
| `dispatch_events.item_id` | `items.id` | CASCADE |
| `dispatch_events.admission_id` | `admission_queue.id` | CASCADE |
| `item_capabilities.item_id` | `items.id` | CASCADE |
| `item_edges.to_item_id` | `items.id` | CASCADE |
| `item_edges.from_item_id` | `items.id` | CASCADE |
| `item_events.session_id` | `work_sessions.id` | SET NULL |
| `item_events.attempt_id` | `attempts.id` | SET NULL |
| `item_events.item_id` | `items.id` | RESTRICT |
| `item_state.item_id` | `items.id` | CASCADE |
| `item_tags.item_id` | `items.id` | CASCADE |
| `items.parent_id` | `items.id` | CASCADE |
| `repo_checkouts.repo_id` | `repos.id` | RESTRICT |
| `repo_checkouts.workspace_id` | `workspaces.id` | CASCADE |
| `resume_deliveries.item_id` | `items.id` | CASCADE |
| `usage_events.attempt_id` | `attempts.id` | SET NULL |
| `usage_events.session_id` | `work_sessions.id` | SET NULL |
| `usage_events.item_id` | `items.id` | RESTRICT |
| `webhook_deliveries.admission_id` | `admission_queue.id` | CASCADE |
| `webhook_delivery_attempts.delivery_id` | `webhook_deliveries.id` | CASCADE |
| `work_sessions.parent_session_id` | `work_sessions.id` | SET NULL |
| `work_sessions.item_id` | `items.id` | CASCADE |
| `workspaces.item_id` | `items.id` | CASCADE |

## Check constraints

| table | checks |
|---|---|
| `admission_queue` | `admission_kind`, `admission_status` |
| `attempts` | `attempts_status` |
| `item_edges` | `item_edges_kind` |
| `item_state` | `item_state_status`, `item_state_assignment_pair`, `item_state_human_pair`, `item_state_ready_assigned` |
| `items` | `items_kind`, `items_execution_kind`, `items_root` |
| `repo_checkouts` | `repo_checkouts_state` |
| `repos` | `repos_state` |
| `usage_events` | `usage_source`, `usage_nonneg` |
| `webhook_deliveries` | `delivery_status` |
| `webhooks` | `webhooks_state` |
| `work_sessions` | `work_sessions_kind` |
| `workspaces` | `workspaces_state` |

The rules carried by those checks, which a column listing cannot state:

- An epic has no parent; every story and task has one — the tree is one table,
  not three.
- A `ready` row must name both a harness and an agent.
- `human` only ever pairs with the reserved `human_in_the_loop` harness.
- At most one open attempt per item, and one open admission per item and
  harness — retries update, they do not duplicate.
- A re-planned child replaces rather than duplicates.
- One directory per item, one item per directory; one worktree per workspace,
  one path per worktree.
- A clone cannot vanish under a worktree (`restrict`), but an adopted identity
  moves under it (`cascade` on update).
- Usage is idempotent per harness, agent, session and turn.

## Method

Layer assignment is the longest path over the foreign-key graph; row order
within a layer is a barycenter pass to shorten edges. Not shown: row counts (the
database is empty), and the generated columns `wait_kind` /
`current_child_key` are drawn as ordinary columns.

Not enforced by the database: the capability registry's `requires` chain and the
"declared capability must be satisfied before ready" rule — both live in code,
on top of these rows.

---

`0018_repo_worktrees` head · generated 2026-12-14

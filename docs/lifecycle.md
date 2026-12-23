# Lifecycle

A task starts in `backlog`. Assignment moves it to `ready`, a claim moves it to
`in_progress`, and closing it moves it to `done`. A plain block parks it until
an operator resumes it; a dependency wait returns to `ready` on its own.
Closing the last task closes its story, and the last story closes the epic.

## Task lifecycle

```mermaid
flowchart LR
  Z[backlog] -->|assign| A[ready]
  A -->|unassign| Z
  A -->|claim by id or next| B[in_progress]
  B -->|heartbeat / update| B
  B -->|lease expires| A
  B -->|done| C[done]
  B -->|block| D[blocked]
  A -->|delegate| G[child task for worker]
  B -->|delegate| G
  G -->|parent waits| D
  D -->|manual resume| A
  D -->|deps resolve| A
  C -->|last task| E[story done]
  E -->|last story| F[epic done]
```

A lease expiry keeps the assignee so a dispatcher can re-wake the same worker;
only the status returns to `ready`.

Delegation keeps the accountable on the parent: each child carries the
worker, the parent depends on every child and waits in `blocked`, and the
watcher returns the parent to `ready` for the accountable when every child is
terminal. A dependency-blocked parent accepts another child, so a fan-out can
be built in parallel. `childKey` + `visitSeq` make a retry idempotent and let
a later round reuse the lane. `backlog_block` with `blockedBy` enters the same
wait; a plain block requires `backlog_resume`.

```mermaid
flowchart LR
  P[parent: ready or in_progress] -->|backlog_delegate| C[child: ready for worker]
  P -->|same call| D[parent: blocked on child]
  C -->|claim / work| W[child: in_progress]
  W -->|done, cancelled or dropped| R[all deps resolved]
  R -->|watcher resume| P2[parent: ready for accountable]
```

## Attempt lifecycle

```mermaid
flowchart LR
  A[claim] --> B[running]
  B -->|heartbeat| B
  B -->|done| C[done]
  B -->|block with gate| D[gated]
  B -->|release / lease expires| E[released]
  B -->|block without gate| E
```

At `MAX_ATTEMPTS` the sweeper blocks the task instead of requeueing it.

## Dispatch execution lifecycle

Delivery fans out to every consumer; execution is single-flight. A task uses
`backlog_claim`; a story/append/review wake uses `backlog_accept_wake`. Tasks
stamp owner and epoch on the work attempt; planner acceptance stamps them on
the admission attempt.

```mermaid
flowchart LR
  A[admission offered] -->|task: backlog_claim| B[in_progress<br/>ownerInstance + leaseEpoch]
  A -->|story/append/review: backlog_accept_wake| C[accepted<br/>leaseEpoch]
  A -->|offer TTL, no winner| Q[queued / retry]
  B -->|update / done / block with current epoch| B
  B -->|missing or stale epoch| X[stale_claim]
  B -->|close| D[done]
  B -->|lease expires| Q
  C -->|work completes| D
  C -->|accepted TTL expires| D
  X -->|re-read recover| B
```

A stale epoch is a refusal, not a takeover: the old session stops and re-reads
`POST /dispatch/recover`. A consumer that does not own the attempt gets neither
the attempt nor a start row.

## Usage triggers

Usage rides on the same sessions but is tracked separately from item status. It
is armed by the first item-touching winch call (T0), fired when the host
finalizes a turn (T1), and written by `POST /usage` (T2). A planner wake's
`backlog_accept_wake` carries no item id, so the first `backlog_get` or
`backlog_append` is what binds the session and arms reporting.

```mermaid
flowchart LR
  A[first item-touching call<br/>claim · get · update · append] --> T0([T0 · session bound])
  T0 --> B[turn final]
  B --> T1([T1 · host usage snapshot])
  T1 --> P[POST /usage]
  P --> T2([T2 · usage_events row])
```

A duplicate or expired delivery starts no session, so it produces no usage row. See [Webhooks → Usage ingestion](webhooks.md#usage-ingestion) for
the endpoint and the per-journey trigger table.

## Ask-gated MCP approvals

Profiles can mark granted tools or dispatched actions in `ask`; precedence is
deny > ask > allow and the gate applies only to HTTP MCP calls after profile
authorization, schema parsing and identity resolution.

```mermaid
flowchart LR
  A[HTTP tools/call] -->|ask match| B[pending approval + human task]
  B --> C[target parked with exact snapshot]
  C -->|winch hitl resolve --approve| D[approved]
  C -->|winch hitl resolve --deny| E[denied]
  D -->|notify waiter, consume once| F[restore target, run handler]
  E -->|notify waiter, cancel task| G[restore target if last blocker, approval_denied]
```

- The first existing top-level target in `taskId, itemId, id, storyId, epicId`
  order becomes the approval task's parent and gets a dependency edge plus an
  approval park snapshot; no target creates a root approval task. Blocked
  (outside an approval park), done, cancelled or deleted targets reject the
  ask. Overlapping asks join the existing park and only the last blocker
  restores the saved base state.
- Approval identity is `tool + canonical args + origin` (`agent + harness +
  session`); transport keys and profile are excluded. A duplicate pending call
  returns `approval_pending` with the existing id and creates no task.
- Pending waits have no timeout and rows remain as an audit ledger. A client
  disconnect leaves the approval pending; if it was approved meanwhile, its task
  stays `in_progress` until the matching retry consumes it exactly once and
  closes it `done`. Denial cancels the task and returns `approval_denied` with
  the approval id, decision, decider and note.
- Decisions are CLI-only via `winch hitl resolve <itemId> --approve|--deny
  [--note text]`; there are no MCP approval tools and no top-level `winch
  resolve`. After committing the decision the CLI posts to the loopback runtime
  `POST /internal/approvals/notify` endpoint recorded in `mcp_runtime_endpoints`;
  missing endpoint, refusal or no waiter is a successful no-op, while other
  notify failures warn and exit nonzero without rolling back the decision.

## Gate lifecycle

```mermaid
flowchart LR
  A[ready or in_progress] -->|openGate with gateType| B[blocked / gate open]
  B -->|resume| C[ready]
  B -->|caller names another actor| B
  B -->|second resume| X[not_resumable]
  B -->|unmerged PR close| C
```

Claim leases, attempt caps, and gate checks:

- **Claim**: atomic CAS under a lease. Highest-priority ready task selected when no id given. Human work uses the reserved `human` / `human_in_the_loop` pair: it keeps `ready`/`in_progress` but is never claimable by an agent.
- **Dependencies**: forward-only, cycle-checked. Cancelled and dropped deps count as resolved; a dependency-wait parent returns to `ready` when every dep is terminal.
- **Gates**: `backlog_block` opens a gate when `gateType` is given; `backlog_resume` returns it to `ready` and clears the assignment. A caller that names another actor is refused. A block with `blockedBy` and no `gateType` is a dependency wait, not a gate.
- **Close**: closing the last task closes its story; closing the last story closes the epic and wakes the planner.
- **Lease sweeper**: claims self-heal on next tick when the lease expires without heartbeats.
- **Fencing**: wake-owned attempts carry `ownerInstance` and `leaseEpoch`; `backlog_update`, `backlog_done` and `backlog_block` refuse a missing or stale epoch. When an active lease expires without a settle, the delivery pump moves the attempt to another consumer of the harness with `leaseEpoch + 1` and delivers it as `execution: "active"` to that consumer alone.

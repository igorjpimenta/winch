# winch architecture notes

The long-form rationale behind each module. The code keeps the rule it must
uphold; this file keeps the explanation, in one place, where it can be
corrected once.

## Event envelope (`src/webhook/envelope.js`)

Stored transition rows go in, subscriber envelopes out. No socket lives here.
Webhook wakes are the main event driver (delivery.js via server.js); the
store write hook and the dispatch boot catch-up share this one shape.

`kindForEvent` produces a stable kind for a stored transition. Structural
inference covers `task.*` (created, claimed, progressed, completed, released,
blocked, cancelled, updated) and `gate.*` (opened, resolved, dissolved);
producers may store `story.*`, `deps.*` and `release.*`. A stored `kind` wins;
otherwise the row maps by transition structure alone.

## Readiness (`src/ready-queue.js`)

A task is *ready* iff:

- status = `ready` (which the store only permits for an assigned pair)
- all of its outgoing deps resolve to status in `{done, cancelled}`
- nearest story status in `{ready, in_progress}`
- (when `agentId` is supplied) assigned to the same harness:agent pair
- (when capabilities supplied) intersection with task/story tags is non-empty

The reserved `human` / `human_in_the_loop` pair is ready for a person, never
for an agent: dispatchers must keep it out of agent wake lists.

Ordering: priority DESC (cascading story/epic priority on tie), then
`created_at` ASC.

## MCP transports (`src/mcp-http.js`, `src/mcp.js`)

stdio (`mcp.js`) is one pipe per spawn: the spawner is the sole peer, so
stdio auth is the transport's job and every log line goes to stderr — stdout
is the JSON-RPC channel and nothing else may be written to it.

HTTP (`mcp-http.js`) is the same tools + same identity contract behind one
TCP socket, many harnesses as HTTP clients instead of one pipe per spawn.
Ships as a portable container image; runs anywhere (VPS, compose, k8s) — no
cloud-specific APIs. Auth: `Authorization: Bearer <WINCH_BEARER>` checked
before any tool runs (WINCH_BEARER required; missing/empty refuses to
start). Terminate TLS in front (reverse proxy / ingress) — the server itself
speaks plain HTTP. Identity: `X-Winch-Harness: <name>` declares the harness
per session and must be a usable layer; agent+session still arrive per call
via `_meta.winch` (openclaw) or stamped args (opencode) — identical to stdio
resolution.

Identity fields are declared on the root input schema (optional, so schemas
stay backward compatible) rather than in each `TOOL_DEF`, because companions
that can only mutate args (e.g. opencode's hook) stamp these and
`resolveIdentity` reads them — plus `args._meta.winch` for twins whose hook
output lands inside arguments — when `_meta` is unreachable. Identity is a
transport concern, not a tool-domain one: like `_meta`, it rides every call
without belonging to any tool's vocabulary.

## Identity contract (`src/identity.js`, `plugins/README.md`)

The server is CONSTRUCTED with the harness it serves (each MCP entry names
its own consumer); the agent and session of each call arrive with the work —
the calling harness's job to stamp, via the `before_tool_call` companion
plugin, exactly the way lineage attributes per-call cost to an agent and a
session instead of a configured default.

Nothing defaults, ever: an unnamed harness refuses construction, and an
unstamped call refuses execution. A key that cannot say which harness and
which of its calls it belongs to would poison claims.

## Store data model (`src/store/index.js`)

One recursive `items` table holds epics, stories and tasks; `item_state`
carries the mutable half, `attempts` one row per claim, `work_sessions` the
actor, `item_events` the append-only ledger. The `epic`/`story`/`task`
facades preserve the tool-facing method names on top of that model.

The tree is `parent_id`: a task can split into subtasks without a schema
change.

## Merge detection (`src/merges.js`)

gh reports PR state as MERGED / CLOSED / OPEN — `merges.js` normalizes,
callers pass raw values.

HITL: a marker may name the parent or its human-review child. On MERGED,
open HITL children close first, the PR attaches as a `pr` artifact, then
waiting parents cascade to done once deps resolve.

## Watcher tick (`src/watcher.js`)

One delivery-watcher tick: sweep expired leases, compute the claimable set,
emit a wake manifest for the cron that drives it. Claimable-ness is a stored
predicate (ready-queue SQL over deps/status columns), so the next tick
recomputes the same set — a missed or delayed wake costs only latency.

## Schema ownership (`src/schema.js`)

Drizzle owns the table/column types, constraints, indexes, generated columns
and relations; drizzle-kit generates the SQL in `.migrations/` from
`schema.js`. The `src/store` modules query these tables directly.

## Config layering (`src/config.js`)

Nothing here is required: every knob has a safe default, so a server started
with no config behaves exactly like the old hardcoded one. Identity is the
opposite — the triple refuses when absent. Config never refuses for being
absent; it refuses only for being malformed, naming the key, the way a bad
harness declaration does.

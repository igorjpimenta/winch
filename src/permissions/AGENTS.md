# Permissions and profiles

Permissions and profile tokens compile `~/.winch/permissions.yaml` into
per-request tool grants and validate the hashed tokens that select one profile.
The user-facing contract is [`README.md`](README.md).

Profiles depend on a tool grant surface (`surface.js`), not on capability
internals. Direct tools compile to one flat constraint; dispatched tools
delegate their action catalogue, argument schema and action/class admission to
an adapter supplied by the tool owner. `src/tools/tool-surface.js` composes the
adapters; the capability adapter lives beside capability dispatch in
`src/tools/capability.js` and is combined with the runtime capability registry
there. `src/permissions/*` imports no capability registry.

## Layout

| path | holds |
|---|---|
| `src/permissions/index.js` | public surface; keep exports stable |
| `src/permissions/common.js` | paths, `PermissionsError`, value helpers |
| `src/permissions/yaml.js` | strict YAML parsing and key/line diagnostics |
| `src/permissions/constraints.js` | `allow`/`deny`/`allowValues`/`denyValues` validation |
| `src/permissions/surface.js` | generic tool grant surface and adapter registry |
| `src/permissions/tools.js` | tool globs, direct grants, dispatch grants, wildcard expansion |
| `src/permissions/compile.js` | root shape, `extends`, snapshot compilation |
| `src/permissions/lifecycle.js` | accept/reject, last-good fallback, CLI loader, watcher |
| `src/permissions/README.md` | permissions, profiles and token contract |
| `src/permissions/access.js` | request scope, visibility, single `authorizeToolCall` gate, constraint evaluation and `shouldAskToolCall` |
| `src/tools/tool-surface.js` | composition root: builds the runtime tool surface from tool-owner adapters |
| `src/tools/ownership.js` | shared ownership precondition and profile bypass check |
| `src/store/mcp-tokens.js` | hashed token store (`mcp_tokens`) |
| `src/store/approvals.js` | approval ledger, canonical fingerprint, create/decide/consume transitions |
| `src/store/approval-park.js` | exact-state approval park/restore snapshots for any item kind |
| `src/store/runtime-endpoints.js` | `mcp_runtime_endpoints` rows for loopback approval wake |
| `src/approvals/runtime.js` | waiter broker, target extraction, ask gate flow and CLI notify retries |
| `src/mcp/http.js` | per-profile bearer auth, per-request profile resolution, HTTP 403 denials, ask gate and loopback notify |
| `src/tools/capability.js` | capability verb dispatch, ownership gates and the profile grant adapter |
| `test/unit/src/permissions/index.test.js` | facade exports |
| `test/unit/src/permissions/common.test.js` | paths, errors, value guards |
| `test/unit/src/permissions/yaml.test.js` | strict parsing and line diagnostics |
| `test/unit/src/permissions/constraints.test.js` | constraint validation and deny warnings |
| `test/unit/src/permissions/surface.test.js` | tool surface construction and adapter validation |
| `test/unit/src/permissions/tools.test.js` | tool/verb compilation, wildcards and ask map compilation |
| `test/unit/src/permissions/compile.test.js` | root shape, inheritance and snapshots |
| `test/unit/src/permissions/lifecycle.test.js` | last-good fallback, rejected copies, warning comments, watcher |
| `test/unit/src/permissions/access.test.js` | visibility, constraint reasons, ownership bypass and ask predicate |
| `test/unit/src/store/approvals.test.js` | approval ledger, fingerprint, park/restore and runtime endpoint rows |
| `test/unit/src/approvals/runtime.test.js` | waiter broker, gate flow, target extraction and notify semantics |
| `test/unit/src/tools/tool-surface.test.js` | runtime tool surface composition and extensions |
| `test/unit/src/tools/ownership.test.js` | shared ownership gate and bypass semantics |
| `test/unit/src/store/mcp-tokens.test.js` | token hashing, resolve and revocation |
| `test/unit/src/mcp/http.test.js` | startup, auth, filtering, denials and reload |
| `test/unit/src/tools/capability.test.js` | capability dispatch through profile access |

## Invariants

- Compilation is pure: `compilePermissionsText` never touches the filesystem and
  requires an explicit tool surface; no static capability registry default
  exists in the profiles layer. Only lifecycle code writes `.last-good`,
  `.rejected` and warning comments.
- Parse with the YAML `core` schema, strict unique keys, no custom tags.
  Constraint argument names validate against the target tool/action JSON
  Schema; unknown keys, unknown verbs, unknown tools, unmatched wildcards and
  ambiguous wildcard ties are load errors.
- Entity wildcards never swallow errors silently: skipped entities are reported
  as warnings and an empty expansion is still a load error.
- `deny` wins over `allow` and value maps, logging a warning and appending an
  idempotent YAML comment beside the file. Conflicting allowing entries drop.
- `extends` resolves before validation, deep-merges maps, replaces constraint
  fields individually, and inherits `bypassOwnership` unless overridden.
- A compiled snapshot is immutable and maps only matched tool names to grants.
  `tools/list` filters from the same snapshot with original schemas intact.
- Profile tokens are stored only as SHA-256 hex hashes; the raw secret is
  returned once. Revocation takes effect on the next request.
- Invalid active files are renamed to timestamped `.rejected` copies with their
  original bytes preserved and an appended error comment. `.last-good` is the
  only fallback; an invalid file without it refuses startup and CLI loading.
  The watcher compares content hashes so its own warning write does not reload.
- Per-profile bearer tokens are the only HTTP MCP credential: no environment
  bearer and no profile header. When no permissions file is loaded, `/mcp`
  fails closed with `503 permissions_unavailable`; once it loads, every
  request needs exactly one active profile bearer and every denial fails
  closed with a distinct `data.reason`.
- Profile authorization runs once through `authorizeToolCall` before tool-side
  class admission, toggle, ownership or schema checks. `bypassOwnership`
  applies through the shared ownership gate to direct and dispatched tools.
- Ask maps compile against compiled grants and fail closed per entry: invalid,
  unknown or ungranted entries warn and drop while the profile keeps loading.
  Precedence is deny > ask > allow; the gate is HTTP-only and creates no MCP
  approval tools. Approval identity excludes profile and transport keys.
- Pending approvals have no timeout or polling. The CLI commits decisions and
  wakes waiters through the loopback runtime endpoint; duplicate pending calls
  create no task and approval consumes at most once.

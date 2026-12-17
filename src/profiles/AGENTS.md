# Profiles

Profiles and tokens compile `~/.winch/profiles.yaml` into per-request tool
grants and validate the hashed tokens that select one profile. The user-facing
contract is [`README.md`](README.md).

Profiles depend on a tool grant surface (`surface.js`), not on capability
internals. Direct tools compile to one flat constraint; dispatched tools
delegate their action catalogue, argument schema and action/class admission to
an adapter supplied by the tool owner. `src/tools/tool-surface.js` composes the
adapters; the capability adapter lives beside capability dispatch in
`src/tools/capability.js` and is combined with the runtime capability registry
there. `src/profiles/*` imports no capability registry.

## Layout

| path | holds |
|---|---|
| `src/profiles/index.js` | public surface; keep exports stable |
| `src/profiles/common.js` | paths, `ProfileError`, value helpers |
| `src/profiles/yaml.js` | strict YAML parsing and key/line diagnostics |
| `src/profiles/constraints.js` | `allow`/`deny`/`allowValues`/`denyValues` validation |
| `src/profiles/surface.js` | generic tool grant surface and adapter registry |
| `src/profiles/tools.js` | tool globs, direct grants, dispatch grants, wildcard expansion |
| `src/profiles/compile.js` | root shape, `extends`, snapshot compilation |
| `src/profiles/lifecycle.js` | accept/reject, last-good fallback, CLI loader, watcher |
| `src/profiles/README.md` | profiles and token contract |
| `src/profiles/access.js` | request scope, visibility, single `authorizeToolCall` gate and constraint evaluation |
| `src/tools/tool-surface.js` | composition root: builds the runtime tool surface from tool-owner adapters |
| `src/tools/ownership.js` | shared ownership precondition and profile bypass check |
| `src/store/mcp-tokens.js` | hashed token store (`mcp_tokens`) |
| `src/mcp/http.js` | bearer auth, per-request profile token resolution, HTTP 403 denials |
| `src/tools/capability.js` | capability verb dispatch, ownership gates and the profile grant adapter |
| `test/unit/src/profiles/index.test.js` | facade exports |
| `test/unit/src/profiles/common.test.js` | paths, errors, value guards |
| `test/unit/src/profiles/yaml.test.js` | strict parsing and line diagnostics |
| `test/unit/src/profiles/constraints.test.js` | constraint validation and deny warnings |
| `test/unit/src/profiles/surface.test.js` | tool surface construction and adapter validation |
| `test/unit/src/profiles/tools.test.js` | tool/verb compilation and wildcards |
| `test/unit/src/profiles/compile.test.js` | root shape, inheritance and snapshots |
| `test/unit/src/profiles/lifecycle.test.js` | last-good fallback, rejected copies, watcher |
| `test/unit/src/profiles/access.test.js` | visibility, constraint reasons, ownership bypass |
| `test/unit/src/tools/tool-surface.test.js` | runtime tool surface composition and extensions |
| `test/unit/src/tools/ownership.test.js` | shared ownership gate and bypass semantics |
| `test/unit/src/store/mcp-tokens.test.js` | token hashing, resolve and revocation |
| `test/unit/src/mcp/http.test.js` | startup, auth, filtering, denials and reload |
| `test/unit/src/tools/capability.test.js` | capability dispatch through profile access |

## Invariants

- Compilation is pure: `compileProfilesText` never touches the filesystem and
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
- When no profiles file is loaded, requests with a valid `WINCH_BEARER` run
  unrestricted and profile tokens are ignored for scope. Once profiles load,
  the profile token is mandatory and every denial fails closed with a distinct
  `data.reason`.
- Profile authorization runs once through `authorizeToolCall` before tool-side
  class admission, toggle, ownership or schema checks. `bypassOwnership`
  applies through the shared ownership gate to direct and dispatched tools.

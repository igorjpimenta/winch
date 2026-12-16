# Profiles

Profiles and tokens are a separate layer from capabilities: they compile
`~/.winch/profiles.yaml` into per-request tool grants and validate the hashed
tokens that select one profile. The user-facing contract is
[`README.md`](README.md).

## Layout

| path | holds |
|---|---|
| `src/capabilities/profiles.js` | public surface; keep exports stable |
| `src/capabilities/profiles/common.js` | paths, `ProfileError`, value helpers |
| `src/capabilities/profiles/yaml.js` | strict YAML parsing and key/line diagnostics |
| `src/capabilities/profiles/constraints.js` | `allow`/`deny`/`allowValues`/`denyValues` validation |
| `src/capabilities/profiles/tools.js` | tool globs, class admission, verb grants, wildcard expansion |
| `src/capabilities/profiles/compile.js` | root shape, `extends`, snapshot compilation |
| `src/capabilities/profiles/lifecycle.js` | accept/reject, last-good fallback, CLI loader, watcher |
| `src/capabilities/profiles/README.md` | profiles and token contract |
| `src/capabilities/access.js` | request scope, visibility and constraint evaluation |
| `src/store/mcp-tokens.js` | hashed token store (`mcp_tokens`) |
| `src/mcp/http.js` | bearer auth, per-request profile token resolution, HTTP 403 denials |
| `src/tools/capability.js` | capability verb dispatch and ownership gates |
| `test/unit/src/capabilities/profiles.test.js` | compile, inheritance, lifecycle and watcher |
| `test/unit/src/capabilities/access.test.js` | visibility, constraint reasons, ownership bypass |
| `test/unit/src/store/mcp-tokens.test.js` | token hashing, resolve and revocation |
| `test/unit/src/mcp/http.test.js` | startup, auth, filtering, denials and reload |
| `test/unit/src/tools/capability.test.js` | capability dispatch through profile access |

## Invariants

- Compilation is pure: `compileProfilesText` never touches the filesystem;
  only lifecycle code writes `.last-good`, `.rejected` and warning comments.
- Parse with the YAML `core` schema, strict unique keys, no custom tags.
  Constraint argument names validate against the target tool/verb JSON Schema;
  unknown keys, unknown verbs, unknown tools, unmatched wildcards and ambiguous
  wildcard ties are load errors.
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

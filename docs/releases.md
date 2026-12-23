# Releases

Versions are CalVer (YYYY.MM.DD[-beta.N]). All release lines publish to npmjs;
[`publish.yml`](../.github/workflows/publish.yml) admits tags only — do not
publish by hand.

| Tag | Publishes | Channel |
| --- | --- | --- |
| `YYYY.MM.DD` (bare) | `@igorjpimenta/winch` | `latest` |
| `YYYY.MM.DD-beta.N` | `@igorjpimenta/winch` | `beta` |
| `winch-tui-<calver>` | `@igorjpimenta/winch-tui` | `beta`, or `latest` for a stable |
| `winch-openclaw-<calver>` | `@igorjpimenta/winch-openclaw` | `beta`, or `latest` for a stable |
| `winch-opencode-<calver>` | `@igorjpimenta/winch-opencode` | `beta`, or `latest` for a stable |
| `winch-github-<calver>` | `@igorjpimenta/winch-github` | `beta`, or `latest` for a stable |

Tag admission (enforced by the workflow, per package):

1. tag must be CalVer with an optional prerelease suffix, no zero padding;
2. tag must equal the package's `version` exactly;
3. the tag's date must equal the UTC publish date;
4. a version the registry has ever held is refused — a live version skips the
   publish (re-runs stay green), an unpublished tombstone fails hard;
5. core runs `npm ci` and `npm test` before publishing; the TUI runs its
   package tests, build and `--version` check; a tag whose tests fail publishes
   nothing.

Every tag gets an idempotent GitHub release with the npm link in its notes.

### TUI package

`@igorjpimenta/winch-tui` is an independent release line with its own
trusted-publisher entry (`publish.yml`, job `tui`) and first-publish
bootstrap in `plugins/server/tui/winch`.

### Plugin package order

`@igorjpimenta/winch-github` depends on an exact `@igorjpimenta/winch`
version. Before publishing a plugin tag, verify that exact core version exists
on npm (the `winch-github-*` workflow job fails with a clear message if not):
publish the matching core tag first — as a beta too when the plugin version is
a prerelease — then push `winch-github-<calver>`. The plugin's first publish is
a beta (`-beta.N`), so it follows the new-package bootstrap below with
`--tag beta` and never moves `latest`; its own trusted-publisher entry is
`publish.yml`, job `github`.

## Auth

Trusted Publishing (OIDC) on every line: the workflow exchanges its id-token
for a short-lived publish token scoped by the package's trusted-publisher
entry on npmjs (repository `igorjpimenta/winch`, workflow `publish.yml`). No
stored token. Each package needs its entry created once on npmjs.com — package
→ Settings → Trusted Publisher — before its first publish through this path;
a freshly created entry can take hours before the exchange accepts it, and the
first publish within two days or the entry expires uneditable.

A package that has never been on npmjs — including `@igorjpimenta/winch-tui`
and `@igorjpimenta/winch-github` on their first beta — needs one interactive
publish before any of that: the exchange answers `package not found`, so the
tag workflow cannot create it. Run `npm publish --tag beta` from the package
directory (repo root for core, `plugins/server/tui/winch` for the TUI,
`plugins/server/github/winch` for the GitHub plugin) with 2FA, then
`npm trust github <pkg> --repo igorjpimenta/winch --file publish.yml
--allow-publish`. npm also tags a package's first publish `latest`, so point
`beta` at it and drop `latest`:

    npm dist-tag add <pkg>@<version> beta
    npm dist-tag rm <pkg> latest

That version carries no provenance; the next tag does.
A new package's packument 404s for a few minutes after the upload returns 202.

## dist-tags

- a prerelease publishes under `beta`, a stable under `latest`, on every line;
- betas never move `latest`: a beta-only line has no `latest` until its first
  stable, so installs during the beta period must name `@beta`;
- the one npm-side exception is the first-ever publish of a package, which the
  registry tags `latest` whatever `--tag` asks for. An authenticated
  `npm dist-tag` is the only way to move or remove that tag.


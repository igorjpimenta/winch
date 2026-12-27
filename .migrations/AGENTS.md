# Migrations

Core schema lives in `src/store/schema.js` as Drizzle tables. `.migrations/` holds
the generated SQL, Drizzle journal and snapshots applied by `src/store/db.js`
on every store open. `npm run db:generate` runs drizzle-kit through
`drizzle.config.js`; never write migration SQL by hand when the schema can
generate it.

## Layout

| path | holds |
|---|---|
| `0000_<tag>.sql` … | one ordered migration per journal entry; `<tag>` matches the journal `tag` |
| `meta/_journal.json` | ordered entries with `idx`, `when`, `tag` and `breakpoints` |
| `meta/<idx>_snapshot.json` | the Drizzle schema snapshot after that journal entry |

Snapshots are named by their zero-padded index and never by the tag, so the SQL
and journal tag naming stays independent of the snapshot filename.

## Naming

Name the migration when generating it instead of renaming files afterwards.
Drizzle accepts `--name` on `generate`: pass a descriptive snake_case tag naming
the table or change it introduces:

```sh
npm run db:generate -- --name tool_events
```

That writes `<idx>_tool_events.sql`, sets the journal `tag` to
`<idx>_tool_events`, and leaves the snapshot as `meta/<idx>_snapshot.json`.
Without `--name`, Drizzle generates a random tag such as `0020_hard_romulus`; if
that happened while the migration is still unreleased, regenerate it with
`--name` rather than hand-renaming its SQL and journal tag.

## Immutability and drift

- An applied migration is a snapshot: never edit, delete or reorder it, and
  never rewrite its snapshot. Append a new migration instead.
- While a migration is still unreleased on a branch, editing its generated SQL
  or snapshot and regenerating is allowed; keep the snapshot chain's `id` and
  `prevId` links intact.
- Schema and snapshots must agree. CI runs `npx drizzle-kit generate` and fails
  when `.migrations/` changes, so run it before committing and commit the
  generated SQL, journal and snapshot together.
- `src/store/db.js` disables foreign-key enforcement for the migration run and
  then fails on any `foreign_key_check` violation; a table rebuild migration
  must leave no orphaned references.
- Plugin packages own separate `.migrations/` directories generated from their
  own `schema.js`; see `plugins/server/AGENTS.md` for their journal/checksum
  rules.

## Changing the schema

1. Edit `src/store/schema.js`.
2. Run `npm run db:generate -- --name <snake_case_tag>` and commit the new SQL,
   journal entry and snapshot.
3. Run `npm test`; the store tests apply migrations against a fresh database and
   assert the expected tables and ledger state.

## Recovery note

Store-layout changes affect recovery: the backup/restore procedure and the
`incompatible migration history` refusal live in `README.md` (backup and
troubleshooting sections). When a migration changes the store layout, say in
the PR body what it means for restoring an older backup.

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

Snapshots are named by their zero-padded index and never by the tag: renaming a
migration's tag does not rename its snapshot.

## Naming

Drizzle generates random tags such as `0020_hard_romulus`. Before a migration is
released, give it a descriptive snake_case tag naming the table or change it
introduces, and keep the SQL filename and journal `tag` identical:

- rename `<idx>_<random>.sql` to `<idx>_<description>.sql`;
- change the matching `tag` in `meta/_journal.json`;
- leave `meta/<idx>_snapshot.json` untouched.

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
2. Run `npm run db:generate` and commit the new SQL, journal entry and snapshot.
3. Rename an unreleased random tag to a descriptive one (SQL filename + journal
   `tag`) if the change names a table or concept.
4. Run `npm test`; the store tests apply migrations against a fresh database and
   assert the expected tables and ledger state.

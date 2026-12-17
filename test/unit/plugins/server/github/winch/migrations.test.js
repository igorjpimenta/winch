import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { migrations } from "../../../../../../plugins/server/github/winch/migrations.js";

const MIGRATIONS_FOLDER = path.resolve(import.meta.dirname, "../../../../../../plugins/server/github/winch/.migrations");

test("migrations load from the drizzle-kit journal in order", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
  );
  assert.deepEqual(migrations.map((m) => m.id), journal.entries.map((entry) => entry.tag));
  for (const migration of migrations) {
    assert.equal(
      migration.sql,
      fs.readFileSync(path.join(MIGRATIONS_FOLDER, `${migration.id}.sql`), "utf8"),
    );
  }
});

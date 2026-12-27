// migrations.test.js — plugin migration ledger, ordering/checksum refusal and
// transactional application on top of a real SQLite store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import {
  migrationChecksum,
  runPluginMigrations,
} from "../../../../src/plugins/migrations.js";

function tempStore(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-pmig-"));
  const store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

const plugin = (migrations, name = "demo") => ({ name, migrations });

function declaredMigrations() {
  return [
    { id: "001_a", sql: "CREATE TABLE demo_a (id TEXT);" },
    { id: "002_b", sql: "CREATE TABLE demo_b (id TEXT);" },
  ];
}

test("plugin migrations apply once in id order inside plugin_migrations", (t) => {
  const store = tempStore(t);
  const plugins = [plugin([
    { id: "002_second", sql: "CREATE TABLE demo_b (id TEXT);" },
    { id: "001_first", sql: "CREATE TABLE demo_a (id TEXT);" },
  ])];
  runPluginMigrations({ db: store.db, plugins });
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='demo_a'").get());
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='demo_b'").get());
  const rows = store.db.prepare("SELECT * FROM plugin_migrations WHERE plugin='demo' ORDER BY migration_id").all();
  assert.deepEqual(rows.map((r) => r.migration_id), ["001_first", "002_second"]);
  const sqlA = "CREATE TABLE demo_a (id TEXT);";
  assert.equal(rows[0].checksum, migrationChecksum(sqlA));
  runPluginMigrations({ db: store.db, plugins });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin='demo'").get().n, 2);
});

test("a failed migration rolls back its table and ledger row", (t) => {
  const store = tempStore(t);
  const plugins = [plugin([
    { id: "001_ok", sql: "CREATE TABLE demo_ok (id TEXT);" },
    { id: "002_bad", sql: "CREATE TABLE demo_bad (id TEXT); CREATE TABLE broken (;" },
  ])];
  assert.throws(() => runPluginMigrations({ db: store.db, plugins }), /migration "002_bad" failed/);
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='demo_ok'").get(), undefined);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM plugin_migrations WHERE plugin='demo'").get().n, 0);
});

test("changed checksum, inserted earlier id, unknown row and downgrade refuse startup", (t) => {
  const store = tempStore(t);
  const declared = declaredMigrations();
  runPluginMigrations({ db: store.db, plugins: [plugin(declared)] });
  assert.throws(
    () => runPluginMigrations({ db: store.db, plugins: [plugin([
      { id: "001_a", sql: "CREATE TABLE demo_a (id TEXT, x INTEGER);" },
      { id: "002_b", sql: declared[1].sql },
    ])] }),
    /checksum changed/,
  );
  assert.throws(
    () => runPluginMigrations({ db: store.db, plugins: [plugin([
      { id: "000_insert", sql: "CREATE TABLE demo_z (id TEXT);" },
      ...declared,
    ])] }),
    /migration order changed|unknown/,
  );
  assert.throws(
    () => runPluginMigrations({ db: store.db, plugins: [plugin(declared.slice(0, 1))] }),
    /downgrade refused/,
  );
  store.db.prepare("UPDATE plugin_migrations SET migration_id='002_unknown' WHERE migration_id='002_b'").run();
  assert.throws(
    () => runPluginMigrations({ db: store.db, plugins: [plugin(declared)] }),
    /unknown/,
  );
});

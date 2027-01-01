import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PermissionsError,
  deepClone,
  deepMerge,
  defaultPermissionsPath,
  isJsonValue,
  isPlainObject,
  lastGoodPath,
  resolvePermissionsPath,
} from "../../../../src/permissions/common.js";

test("profile paths resolve under the user's home directory", () => {
  assert.equal(defaultPermissionsPath("/home/alice"), "/home/alice/.winch/permissions.yaml");
  assert.equal(resolvePermissionsPath("/home/alice"), "/home/alice/.winch/permissions.yaml");
  assert.equal(lastGoodPath("/tmp/permissions.yaml"), "/tmp/permissions.yaml.last-good");
});

test("PermissionsError carries key path and defaults line/column", () => {
  const error = new PermissionsError("wrong type", {
    keyPath: "profiles.worker.tools",
    line: 4,
    column: 7,
  });
  assert.equal(error.name, "PermissionsError");
  assert.equal(error.message, "profiles.worker.tools: wrong type");
  assert.equal(error.detail, "wrong type");
  assert.equal(error.keyPath, "profiles.worker.tools");
  assert.equal(error.line, 4);
  assert.equal(error.column, 7);

  const bare = new PermissionsError("bad yaml");
  assert.equal(bare.message, "bad yaml");
  assert.equal(bare.keyPath, null);
  assert.equal(bare.line, 1);
  assert.equal(bare.column, 1);
});

test("value guards accept plain JSON values and reject the rest", () => {
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject("x"), false);

  assert.equal(isJsonValue(null), true);
  assert.equal(isJsonValue("x"), true);
  assert.equal(isJsonValue(true), true);
  assert.equal(isJsonValue(42), true);
  assert.equal(isJsonValue([1, { a: false }]), true);
  assert.equal(isJsonValue(Number.NaN), false);
  assert.equal(isJsonValue(Number.POSITIVE_INFINITY), false);
  assert.equal(isJsonValue(undefined), false);
  assert.equal(isJsonValue(() => {}), false);
  assert.equal(isJsonValue([1, undefined]), false);
  assert.equal(isJsonValue({ a: Number.NaN }), false);
});

test("deepClone and deepMerge copy nested containers without aliasing", () => {
  const source = { a: { b: [1, { c: 2 }] } };
  const cloned = deepClone(source);
  assert.deepEqual(cloned, source);
  assert.notEqual(cloned, source);
  assert.notEqual(cloned.a, source.a);
  assert.notEqual(cloned.a.b, source.a.b);
  assert.notEqual(cloned.a.b[1], source.a.b[1]);

  const merged = deepMerge(
    { a: { keep: true, replace: 1 }, list: [1, 2] },
    { a: { replace: 2, added: true }, list: [3] },
  );
  assert.deepEqual(merged, { a: { keep: true, replace: 2, added: true }, list: [3] });
  merged.a.keep = false;
  assert.equal(cloned.a.b[1].c, 2);
  assert.deepEqual(deepMerge({ a: 1 }, null), null);
  assert.deepEqual(deepMerge(null, { a: 1 }), { a: 1 });
});

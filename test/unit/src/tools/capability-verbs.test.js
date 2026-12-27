import test from "node:test";
import assert from "node:assert/strict";
import { validateVerbArgs, declaredVerbError, verbsOf } from "../../../../src/tools/capability-verbs.js";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: {
    url: { type: "string" },
    retries: { type: "integer" },
    mode: { type: "string", enum: ["a", "b"] },
  },
};

test("validateVerbArgs accepts valid args and defaults empty raw to {}", () => {
  assert.deepEqual(validateVerbArgs("cap", "check", schema, { url: "https://x", retries: 2 }), { args: { url: "https://x", retries: 2 } });
  assert.deepEqual(validateVerbArgs("cap", "check", { type: "object", properties: {} }), { args: {} });
});

test("validateVerbArgs refuses non-object args, unknown keys, missing required, bad types", () => {
  assert.match(validateVerbArgs("cap", "check", schema, "nope").error, /args must be an object/);
  assert.match(validateVerbArgs("cap", "check", schema, { url: "u", extra: 1 }).error, /does not take "extra"/);
  assert.match(validateVerbArgs("cap", "check", schema, {}).error, /requires url/);
  assert.match(validateVerbArgs("cap", "check", schema, { url: "u", retries: "two" }).error, /retries must be integer/);
  assert.match(validateVerbArgs("cap", "check", schema, { url: "u", mode: "z" }).error, /mode must be one of/);
});

test("declaredVerbError names the declared verbs, or none", () => {
  const store = { capability: { modules: { cap: { meta: { verbs: { alpha: {}, beta: {} } } } } } };
  assert.equal(declaredVerbError(store, "cap", "gamma"), 'cap: unknown verb "gamma" — declared verbs: alpha, beta');
  const empty = { capability: { modules: { cap: { meta: { verbs: {} } } } } };
  assert.equal(declaredVerbError(empty, "cap", "alpha"), 'cap: unknown verb "alpha" — declared verbs: (none)');
});

test("verbsOf reads the module meta", () => {
  const store = { capability: { modules: { cap: { meta: { verbs: { alpha: { class: "read" } } } } } } };
  assert.deepEqual(verbsOf(store, "cap"), { alpha: { class: "read" } });
  assert.deepEqual(verbsOf(store, "missing"), {});
});

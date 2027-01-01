import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConstraint } from "../../../../src/permissions/constraints.js";
import { parseYaml } from "../../../../src/permissions/yaml.js";

const FILE = "/tmp/permissions.yaml";
const SCHEMA = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string" },
    flags: { type: "array" },
    taskId: { type: "string" },
    note: { type: "string" },
  },
};

function parse(raw, schema = SCHEMA) {
  const { doc, lineCounter, value } = parseYaml(
    "profiles:\n  p:\n    tools:\n      t:\n        constraint:\n          value: null\n",
    FILE,
  );
  void value;
  const warnings = [];
  const constraint = parseConstraint(
    raw,
    ["profiles", "p", "tools", "t"],
    schema,
    doc,
    lineCounter,
    warnings,
  );
  return { constraint, warnings };
}

test("parseConstraint builds normalized key lists and deep-cloned value maps", () => {
  const raw = {
    allow: ["id", "id", "flags"],
    deny: ["note", "note"],
    allowValues: { flags: [[1, { ok: true }]] },
    denyValues: { taskId: ["TASK-1"] },
  };
  const { constraint, warnings } = parse(raw);
  assert.deepEqual(warnings, []);
  assert.deepEqual(constraint.allow, ["id", "flags"]);
  assert.deepEqual(constraint.deny, ["note"]);
  assert.deepEqual(constraint.allowValues.get("flags"), [[1, { ok: true }]]);
  assert.deepEqual(constraint.denyValues.get("taskId"), ["TASK-1"]);
  assert.notEqual(constraint.allowValues.get("flags"), raw.allowValues.flags);
  assert.notEqual(constraint.allowValues.get("flags")[0][1], raw.allowValues.flags[0][1]);
  assert.notEqual(constraint.denyValues.get("taskId"), raw.denyValues.taskId);
});

test("parseConstraint allows omission and null allow lists", () => {
  const omitted = parse({}).constraint;
  assert.equal(omitted.allow, null);
  assert.deepEqual(omitted.deny, []);
  assert.equal(omitted.allowValues.size, 0);
  assert.equal(omitted.denyValues.size, 0);

  const empty = parse({ allow: [] }, { type: "object", properties: { id: { type: "string" } } }).constraint;
  assert.deepEqual(empty.allow, []);
});

test("parseConstraint requires allow to cover every required argument", () => {
  assert.throws(
    () => parse({ allow: ["flags"] }),
    /allow must include required arg id — schema required: id/,
  );
  assert.throws(
    () =>
      parse(
        { allow: ["flags"] },
        { type: "object", required: ["id", "taskId"], properties: SCHEMA.properties },
      ),
    /allow must include required args id, taskId/,
  );
});

test("parseConstraint rejects malformed values and unknown argument keys", () => {
  assert.throws(() => parse([]), /constraint must be a map/);
  assert.throws(() => parse({ nope: true }), /unknown constraint key "nope"/);
  assert.throws(() => parse({ allow: "id" }), /allow must be a list of argument names/);
  assert.throws(() => parse({ allow: ["id", 1] }), /allow entries must be non-empty strings/);
  assert.throws(() => parse({ allow: ["id", ""] }), /allow entries must be non-empty strings/);
  assert.throws(() => parse({ deny: ["nope"] }), /unknown arg "nope".*schema properties/);
  assert.throws(() => parse({ allowValues: [] }), /allowValues must be a map/);
  assert.throws(
    () => parse({ allowValues: { id: "x" } }),
    /allowValues\.id must be a list of JSON values/,
  );
  assert.throws(
    () => parse({ allowValues: { nope: [1] } }),
    /allowValues\.nope: unknown arg "nope"/,
  );
  assert.throws(
    () => parse({ allowValues: { id: [Number.POSITIVE_INFINITY] } }),
    /allowValues\.id entries must be JSON-compatible values/,
  );
  assert.throws(
    () => parse({ denyValues: { nope: ["x"] } }),
    /denyValues\.nope: unknown arg "nope"/,
  );
});

test("deny wins conflicts drop allowing entries and emit path warnings", () => {
  const { constraint, warnings } = parse({
    allow: ["id", "flags"],
    deny: ["flags"],
    allowValues: { flags: ["x"], taskId: ["a"] },
    denyValues: { flags: ["y"], taskId: ["b"] },
  });
  assert.deepEqual(constraint.allow, ["id"]);
  assert.equal(constraint.allowValues.has("flags"), false);
  assert.equal(constraint.allowValues.has("taskId"), false);
  assert.equal(constraint.denyValues.has("flags"), false);
  assert.deepEqual(constraint.denyValues.get("taskId"), ["b"]);
  const messages = warnings.map((w) => w.message);
  assert.ok(messages.some((m) => m.includes("allow.flags dropped (deny also forbids flags)")));
  assert.ok(messages.some((m) => m.includes("allowValues.flags dropped (deny forbids flags)")));
  assert.ok(messages.some((m) => m.includes("allowValues.taskId dropped (denyValues also constrains taskId)")));
  assert.ok(messages.some((m) => m.includes("denyValues.flags dropped (deny forbids flags)")));
});

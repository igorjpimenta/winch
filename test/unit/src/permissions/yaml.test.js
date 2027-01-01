import { test } from "node:test";
import assert from "node:assert/strict";
import { PermissionsError } from "../../../../src/permissions/common.js";
import { frameError, parseYaml } from "../../../../src/permissions/yaml.js";

const FILE = "/tmp/permissions.yaml";

test("parseYaml returns the doc, line counter and plain core value", () => {
  const { doc, lineCounter, value } = parseYaml(
    "profiles:\n  p:\n    tools:\n      backlog_get: {}\n",
    FILE,
  );
  assert.deepEqual(value, { profiles: { p: { tools: { backlog_get: {} } } } });
  assert.equal(typeof doc.contents, "object");
  assert.equal(lineCounter.linePos(1).line, 1);

  const located = frameError(doc, lineCounter, ["profiles", "p", "tools"], "bad tool set");
  assert.ok(located instanceof PermissionsError);
  assert.equal(located.keyPath, "profiles.p.tools");
  assert.equal(located.detail, "bad tool set");
  assert.equal(located.line, 3);
  assert.ok(located.column > 0);
});

test("frameError falls back to the first line when a key path is missing", () => {
  const { doc, lineCounter } = parseYaml("profiles: {}\n", FILE);
  const error = frameError(doc, lineCounter, ["profiles", "missing", "deep"], "missing key");
  assert.equal(error.keyPath, "profiles.missing.deep");
  assert.equal(error.line, 1);
  assert.equal(error.column, 1);
});

test("parseYaml rejects duplicate maps, custom tags and malformed YAML", () => {
  assert.throws(
    () => parseYaml("profiles:\n  p: {}\n  p: {}\n", FILE),
    (error) => error instanceof PermissionsError && /Map keys must be unique/.test(error.message),
  );
  assert.throws(
    () => parseYaml("profiles: !custom {}\n", FILE),
    (error) =>
      error instanceof PermissionsError &&
      /Unresolved tag: !custom|YAML tag "!custom" is not allowed/.test(error.message) &&
      error.line >= 1 &&
      error.column >= 1,
  );
  assert.throws(
    () => parseYaml("profiles: [1, 2\n", FILE),
    (error) => error instanceof PermissionsError && /Unterminated|Flow sequence|end of the stream/i.test(error.message),
  );
});

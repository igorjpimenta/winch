import { test } from "node:test";
import assert from "node:assert/strict";
import { createToolSurface } from "../../../../src/permissions/surface.js";
import { TOOL_DEFS } from "../../../../src/tools/definitions.js";

function adapter(overrides = {}) {
  return {
    toolNames: ["backlog_get"],
    toolSpec() {
      return {
        selectorPath: ["name"],
        actionPath: ["verb"],
        actionArgsPath: ["args"],
      };
    },
    entities() {
      return [{ name: "alpha", actions: [{ name: "read", schema: { type: "object", properties: {} }, class: "read" }] }];
    },
    ...overrides,
  };
}

test("createToolSurface exposes direct tools and adapter-claimed dispatch tools", () => {
  const surface = createToolSurface({ adapters: [adapter()] });
  assert.equal(surface.toolNames.length, TOOL_DEFS.length);
  assert.equal(surface.isDispatch("backlog_get"), true);
  assert.equal(surface.isDispatch("backlog_claim"), false);
  const descriptor = surface.dispatchFor("backlog_get");
  assert.deepEqual(descriptor.selectorPath, ["name"]);
  assert.deepEqual(descriptor.actionPath, ["verb"]);
  assert.deepEqual(descriptor.actionArgsPath, ["args"]);
  assert.deepEqual([...descriptor.entities.get("alpha").keys()], ["read"]);
});

test("createToolSurface refuses unknown tools, duplicate claims and invalid adapters", () => {
  assert.throws(
    () => createToolSurface({ adapters: [adapter({ toolNames: ["missing_tool"] })] }),
    /declared unknown tool/,
  );
  assert.throws(
    () => createToolSurface({ adapters: [adapter(), adapter()] }),
    /multiple tool grant adapters claim/,
  );
  assert.throws(
    () => createToolSurface({ adapters: [{}] }),
    /must provide toolNames/,
  );
  assert.throws(
    () => createToolSurface({ adapters: [adapter({ toolSpec: () => ({ selectorPath: [], actionPath: ["verb"] }) })] }),
    /selectorPath as a non-empty string path/,
  );
});

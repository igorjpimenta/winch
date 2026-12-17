import { test } from "node:test";
import assert from "node:assert/strict";
import * as z from "zod/v4-mini";
import { fieldFromJson, shapeFromJson } from "../../../../src/mcp/schema.js";
import { TOOL_DEFS } from "../../../../src/tools/definitions.js";

test("object fields without declared properties keep arbitrary keys", () => {
  const field = fieldFromJson({ type: "object" });
  const parsed = field.parse({ title: "PR", body: "prose", nested: { flag: true } });
  assert.deepEqual(parsed, { title: "PR", body: "prose", nested: { flag: true } });

  const shape = shapeFromJson({
    type: "object",
    properties: {
      args: { type: "object", description: "verb arguments" },
    },
  });
  const call = z.object(shape).parse({ args: { title: "PR", body: "prose" } });
  assert.deepEqual(call.args, { title: "PR", body: "prose" });
});

test("declared object properties keep only the declared shape", () => {
  const field = fieldFromJson({
    type: "object",
    additionalProperties: false,
    properties: { title: { type: "string" } },
  });
  assert.deepEqual(field.parse({ title: "PR", extra: "dropped" }), { title: "PR" });
});

test("capability tool schemas would strip verb args unless generic objects stay open", () => {
  const prepare = TOOL_DEFS.find((d) => d.name === "backlog_capability_prepare");
  const shape = shapeFromJson(prepare.inputSchema);
  assert.deepEqual(shape.args.parse({ title: "PR", body: "prose" }), { title: "PR", body: "prose" });
});

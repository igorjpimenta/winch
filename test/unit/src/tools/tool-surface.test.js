import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { createRuntimeToolSurface } from "../../../../src/tools/tool-surface.js";

test("runtime tool surface composes capability dispatch actions into the generic surface", () => {
  const surface = createRuntimeToolSurface({ capabilities: CAPABILITIES });
  assert.equal(surface.isDispatch("backlog_capability_prepare"), true);
  assert.equal(surface.isDispatch("backlog_get"), false);
  const descriptor = surface.dispatchFor("backlog_capability_prepare");
  assert.equal(descriptor.entities.get("repo").get("checkout").admitted, true);
  assert.equal(descriptor.entities.get("workspace").get("provision").admitted, true);
});

test("runtime tool surface exposes runtime capability extension actions", () => {
  const repo = CAPABILITIES.repo;
  const capabilities = {
    ...CAPABILITIES,
    repo: {
      ...repo,
      meta: {
        ...repo.meta,
        verbs: {
          ...repo.meta.verbs,
          github_sync: {
            class: "prepare",
            network: true,
            args: { type: "object", properties: { storyId: { type: "string" } } },
          },
        },
      },
    },
  };
  const surface = createRuntimeToolSurface({ capabilities });
  const descriptor = surface.dispatchFor("backlog_capability_prepare");
  assert.equal(descriptor.entities.get("repo").get("github_sync").admitted, true);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { CAPABILITY_TOOL_META } from "../../../../src/tools/definitions.js";
import {
  createCapabilityGrantAdapter,
  createRuntimeToolSurface,
} from "../../../../src/tools/capability-grants.js";

test("capability adapter requires a runtime registry", () => {
  assert.throws(() => createCapabilityGrantAdapter(), /requires the runtime capability registry/);
  assert.throws(() => createCapabilityGrantAdapter({ capabilities: null }), /requires the runtime capability registry/);
});

test("capability adapter maps dispatch tools, classes and runtime extension verbs", () => {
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
  const adapter = createCapabilityGrantAdapter({ capabilities });
  assert.deepEqual(adapter.toolNames, Object.keys(CAPABILITY_TOOL_META));
  const readSpec = adapter.toolSpec("backlog_capability_read");
  assert.deepEqual(readSpec.selectorPath, ["name"]);
  assert.equal(readSpec.defaultEnvelopeAction, "read");
  const bindSpec = adapter.toolSpec("backlog_capability_bind");
  assert.deepEqual(bindSpec.selectorPath, ["capability"]);
  assert.equal(bindSpec.defaultEnvelopeAction, null);
  const repoActions = adapter.entities().find((entity) => entity.name === "repo").actions;
  const sync = repoActions.find((action) => action.name === "github_sync");
  assert.equal(sync.class, "prepare");
  assert.equal(adapter.admitsAction(readSpec, {}, sync), false);
  assert.equal(adapter.admitsAction(bindSpec, {}, sync), false);

  const surface = createRuntimeToolSurface({ capabilities });
  const descriptor = surface.dispatchFor("backlog_capability_prepare");
  assert.equal(descriptor.entities.get("repo").get("github_sync").admitted, true);
  assert.equal(descriptor.entities.get("repo").get("checkout").admitted, true);
  assert.equal(descriptor.entities.get("workspace").get("provision").admitted, true);
});

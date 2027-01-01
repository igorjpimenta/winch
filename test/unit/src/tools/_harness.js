// _harness.js — shared fixture for the per-module tool tests. Not a test file:
// the runner only picks up *.test.js.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { createToolHandlers } from "../../../../src/tools/index.js";
import { compilePermissionsText } from "../../../../src/permissions/index.js";
import { resolveAccess } from "../../../../src/permissions/access.js";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { createRuntimeToolSurface } from "../../../../src/tools/tool-surface.js";

const TEST_SURFACE = createRuntimeToolSurface({ capabilities: CAPABILITIES });

export function profileAccess(yaml, profileName) {
  const { snapshot } = compilePermissionsText(yaml, { surface: TEST_SURFACE });
  return resolveAccess(snapshot, profileName);
}

export const ATLAS = { harness: "test", agent: "atlas", session: "sess-atlas" };
export const WORKER = { harness: "test", agent: "worker", session: "sess-worker" };

export function makeHarness(prefix = "winch-tools-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  const { handle, TOOL_DEFS } = createToolHandlers(store, null);
  const call = (name, args, identity = ATLAS) => handle(name, args, identity);

  function teardown() {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  function seedReadyTask({ assigned = "atlas", taskStatus = "ready", tags = null } = {}) {
    const epic = store.epic.create({ title: "E", status: "in_progress", priority: 80 });
    const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress", acceptance: "AC-1", priority: 70 });
    const task = store.task.create({
      storyId: story.id,
      title: "T",
      status: taskStatus,
      executionKind: "manual",
      assigned,
      assigneeHarness: assigned ? "test" : null,
      tags,
    });
    return { epic, story, task };
  }

  return { dir, store, handle, call, TOOL_DEFS, teardown, seedReadyTask };
}

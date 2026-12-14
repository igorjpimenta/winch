import { workspacePathFor, createWorkspaceSettings } from "./settings.js";
import { createWorkspaceReads } from "./reads.js";
import { createWorkspaceLifecycle } from "./lifecycle.js";

export const meta = {
  name: "workspace",
  kinds: ["task"],
  layer: "workspaces",
  itemKey: { column: "item_id" },
  liveStates: ["active", "draining"],
  summary: "a directory of its own, created with the task and kept until it closes",
  satisfiedBy: "created with the task",
  verbs: {
    provision: {
      class: "prepare",
      network: false,
      summary: "create the task directory if it is missing",
      args: { type: "object", additionalProperties: false, properties: {} },
    },
  },
};

export { workspacePathFor };
export { actions } from "./actions.js";

export function createWorkspaceLayer({ core, defaultRoot }) {
  const { db, now, appendEvent, jsonIn } = core;
  const settings = createWorkspaceSettings({ db, jsonIn, defaultRoot });
  const reads = createWorkspaceReads({ db });
  const lifecycle = createWorkspaceLifecycle({
    db, now, appendEvent, settings, get: reads.get,
  });

  return {
    root: settings.root,
    get: reads.get,
    pathFor: settings.pathFor,
    create: lifecycle.create,
    ensure: lifecycle.ensure,
    provision: (itemId) => lifecycle.ensure(itemId),
    drain: lifecycle.drain,
    promote: lifecycle.promote,
    drop: lifecycle.drop,
    removeDir: lifecycle.removeDir,
    closedActive: lifecycle.closedActive,
    read: reads.read,
    validate: settings.validate,
  };
}

export function ensureWorkspace(store, itemId) {
  const item = store.item.get(itemId, { includeDeleted: true });
  if (!item || item.kind !== "task") return null;
  if (!store.capability.enabled("workspace")) return null;
  return store.workspace.ensure(itemId);
}

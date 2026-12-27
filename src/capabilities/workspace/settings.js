import path from "node:path";

const CONFIG_KEYS = ["root", "retentionMs"];

// Ids are opaque, so anything a filesystem could read as a separator or
// traversal is folded; ids from `newItemId` are already safe.
export function workspacePathFor(root, itemId) {
  const safe = String(itemId).replace(/[^A-Za-z0-9._-]+/g, "_") || "workspace";
  return path.join(root, safe);
}

export function createWorkspaceSettings({ db, jsonIn, defaultRoot }) {
  function config() {
    const row = db.prepare("SELECT config_json FROM capabilities WHERE name='workspace'").get();
    return jsonIn(row?.config_json) ?? {};
  }

  return {
    validate: validateWorkspaceConfig,
    root: () => workspaceRoot({ config, defaultRoot }),
    retentionMs: () => workspaceRetentionMs({ config }),
    pathFor: (itemId) => workspacePath({ config, defaultRoot, itemId }),
  };
}

// Called before the row is written, so a bad root never reaches a layer.
function validateWorkspaceConfig(next) {
  if (next === null || typeof next !== "object" || Array.isArray(next)) {
    throw new Error("workspace: config must be an object");
  }
  for (const key of Object.keys(next)) {
    if (!CONFIG_KEYS.includes(key)) throw new Error(`workspace: unknown config key: ${key}`);
  }
  if (next.root !== undefined) {
    if (typeof next.root !== "string" || next.root.trim() === "") {
      throw new Error("workspace: config.root must be a non-empty string");
    }
    if (!path.isAbsolute(next.root)) throw new Error(`workspace: config.root must be absolute: ${next.root}`);
  }
  if (next.retentionMs !== undefined && (!Number.isInteger(next.retentionMs) || next.retentionMs < 0)) {
    throw new Error("workspace: config.retentionMs must be a non-negative integer");
  }
}

// Read per call so a new root applies without a restart.
function workspaceRoot({ config, defaultRoot }) {
  const configured = config().root;
  if (typeof configured !== "string" || configured.trim() === "") return defaultRoot;
  return path.resolve(configured);
}

function workspaceRetentionMs({ config }) {
  const value = config().retentionMs;
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function workspacePath({ config, defaultRoot, itemId }) {
  return workspacePathFor(workspaceRoot({ config, defaultRoot }), itemId);
}

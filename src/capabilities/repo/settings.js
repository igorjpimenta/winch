import path from "node:path";
import { repoSlug } from "./remote.js";

export function createRepoSettings({ db, jsonIn, defaultRepoRoot }) {
  function enabled(name) {
    const row = db.prepare("SELECT enabled FROM capabilities WHERE name=?").get(name);
    return row ? !!row.enabled : true;
  }

  function config() {
    const row = db.prepare("SELECT config_json FROM capabilities WHERE name='repo'").get();
    return jsonIn(row?.config_json) ?? {};
  }

  return {
    enabled, config,
    repoRoot: () => repoRootOf({ config, defaultRepoRoot }),
    gitDirFor: (key) => gitDirForKey({ config, defaultRepoRoot, key }),
    validate: validateRepoConfig,
  };
}

function repoRootOf({ config, defaultRepoRoot }) {
  const configured = config().repoRoot;
  if (typeof configured !== "string" || configured.trim() === "") return defaultRepoRoot;
  return path.resolve(configured);
}

function gitDirForKey({ config, defaultRepoRoot, key }) {
  return path.join(repoRootOf({ config, defaultRepoRoot }), `${repoSlug(key)}.git`);
}

function validateRepoConfig(next) {
  if (next === null || typeof next !== "object" || Array.isArray(next)) {
    throw new Error("repo: config must be an object");
  }
  for (const key of Object.keys(next)) {
    if (key !== "repoRoot") throw new Error(`repo: unknown config key: ${key}`);
  }
  if (next.repoRoot !== undefined) {
    if (typeof next.repoRoot !== "string" || next.repoRoot.trim() === "") {
      throw new Error("repo: config.repoRoot must be a non-empty string");
    }
    if (!path.isAbsolute(next.repoRoot)) throw new Error(`repo: config.repoRoot must be absolute: ${next.repoRoot}`);
  }
}

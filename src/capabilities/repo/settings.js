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

  function repoRoot() {
    const configured = config().repoRoot;
    if (typeof configured !== "string" || configured.trim() === "") return defaultRepoRoot;
    return path.resolve(configured);
  }

  function gitDirFor(key) {
    return path.join(repoRoot(), `${repoSlug(key)}.git`);
  }

  function validate(next) {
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

  return { enabled, config, repoRoot, gitDirFor, validate };
}

import os from "node:os";
import path from "node:path";

export function defaultProfilesPath(home = os.homedir()) {
  return path.join(home, ".winch", "profiles.yaml");
}

export const resolveProfilesPath = defaultProfilesPath;

export function lastGoodPath(filePath = defaultProfilesPath()) {
  return `${filePath}.last-good`;
}

export class ProfileError extends Error {
  constructor(detail, { keyPath = null, line = 1, column = 1 } = {}) {
    const message = keyPath ? `${keyPath}: ${detail}` : detail;
    super(message);
    this.name = "ProfileError";
    this.detail = detail;
    this.keyPath = keyPath;
    this.line = line;
    this.column = column;
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function isJsonValue(v) {
  if (v === null) return true;
  if (typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (isPlainObject(v)) return Object.values(v).every(isJsonValue);
  return false;
}

export function deepClone(v) {
  if (Array.isArray(v)) return v.map(deepClone);
  if (isPlainObject(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = deepClone(val);
    return out;
  }
  return v;
}

export function deepMerge(base, child) {
  if (!isPlainObject(base) || !isPlainObject(child)) return deepClone(child);
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = deepClone(v);
  for (const [k, v] of Object.entries(child)) {
    if (Object.hasOwn(out, k) && isPlainObject(out[k]) && isPlainObject(v)) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = deepClone(v);
    }
  }
  return out;
}

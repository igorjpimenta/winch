import os from "node:os";
import path from "node:path";

export function defaultDbPath(home = os.homedir()) {
  return path.join(home, ".winch", "store.sqlite");
}

export function resolveDbPath({ env = process.env, home = os.homedir() } = {}) {
  return env.WINCH_DB || defaultDbPath(home);
}

// paths.js — winch's own data directory. The store belongs to the backlog
// server, not to whichever harness happens to launch it.
//
// Precedence: WINCH_DB, then ~/.winch/store.sqlite.

import os from "node:os";
import { currentHome } from "../home.js";
import path from "node:path";

export function defaultDbPath(home = currentHome()) {
  return path.join(home, ".winch", "store.sqlite");
}

export function resolveDbPath({ env = process.env, home = currentHome() } = {}) {
  return env.WINCH_DB || defaultDbPath(home);
}

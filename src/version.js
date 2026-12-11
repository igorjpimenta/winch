// version.js — what this build reports over MCP. Read from package.json so
// the handshake names the artifact that is actually installed; a literal here
// drifts on every release.

import { readFileSync } from "node:fs";

export const VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

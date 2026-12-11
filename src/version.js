// version.js — one source for the reported version, so the handshake cannot
// drift from the installed package.

import { readFileSync } from "node:fs";

export const VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

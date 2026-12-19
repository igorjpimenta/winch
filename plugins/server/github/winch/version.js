// version.js — the plugin's single version source, read once from its
// package.json so the reported version cannot drift from the installed
// package.

import { readFileSync } from "node:fs";

export const VERSION = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
).version;

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { VERSION as CORE_VERSION } from "../../../../src/version.js";

export { CORE_VERSION };

export function tempHome(t, { manifest = null, rawManifest = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "winch-plugins-"));
  const home = path.join(root, "home");
  const winchDir = path.join(home, ".winch");
  mkdirSync(winchDir, { recursive: true });
  if (rawManifest !== null) writeFileSync(path.join(winchDir, "plugins.json"), rawManifest);
  else if (manifest !== null) writeFileSync(path.join(winchDir, "plugins.json"), JSON.stringify(manifest));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, winchDir };
}

export function writePlugin(home, { spec = "@x/plugin", version = CORE_VERSION, dep = CORE_VERSION, exportedVersion = version, source = null, absoluteDir = null } = {}) {
  const dir = absoluteDir ?? path.join(home, ".winch", "node_modules", ...spec.split("/"));
  mkdirSync(dir, { recursive: true });
  const pkg = {
    name: spec.startsWith("/") ? path.basename(spec) : spec,
    version,
    type: "module",
    exports: { ".": "./index.js" },
    dependencies: dep === null ? {} : { "@igorjpimenta/winch": dep },
  };
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(
    path.join(dir, "index.js"),
    source ?? `export const version = ${JSON.stringify(exportedVersion)};
export default {
  name: "fake",
  version: ${JSON.stringify(exportedVersion)},
  register(api) {
    api.registerMigrations([{ id: "001_fake", sql: "CREATE TABLE IF NOT EXISTS fake_table (id TEXT);" }]);
  },
};
`,
  );
  return dir;
}

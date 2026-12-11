import * as workspace from "./workspace.js";

export const CAPABILITIES = { workspace };

export function createCapabilityRegistry({ core, defaultWorkspaceRoot }) {
  return { workspace: workspace.createWorkspaceLayer({ core, defaultRoot: defaultWorkspaceRoot }) };
}

// Draining stays listed so a resumed session keeps what it already has.
export function capabilityNamesFor(db, item) {
  const names = db.prepare("SELECT name FROM capabilities WHERE enabled=1 ORDER BY name ASC").all()
    .map((row) => row.name)
    .filter((name) => {
      const kinds = CAPABILITIES[name]?.meta.kinds;
      return !kinds || kinds.includes(item.kind);
    });
  for (const [name, capability] of Object.entries(CAPABILITIES)) {
    if (names.includes(name) || !capability.meta.layer) continue;
    const live = db.prepare(`SELECT 1 FROM ${capability.meta.layer} WHERE item_id=? AND state IN ('active','draining')`).get(item.id);
    if (live) names.push(name);
  }
  return names.sort();
}

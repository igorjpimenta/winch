// core.js — the plugin's only core import: the public root surface of
// @igorjpimenta/winch. Order matters: a source checkout must resolve the
// sibling src tree, never a node_modules copy, or the core loads twice and
// exports stop being reference-equal across importers. The publish job
// installs the registry core into plugins/server/github/winch/node_modules,
// so only a checkout without the sibling src tree — an installed plugin —
// falls through to the package specifier.

let core;
try {
  core = await import("../../../../src/index.js");
} catch (err) {
  if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
  try {
    core = await import("@igorjpimenta/winch");
  } catch {
    throw err;
  }
}

export const {
  VERSION,
  attachArtifact,
  inferArtifactKind,
  isHitlChild,
  openHitlChildren,
  hitlParents,
  closeHitlAndFreeParents,
  depsResolved,
} = core;

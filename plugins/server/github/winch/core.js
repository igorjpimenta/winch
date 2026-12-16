// core.js — the plugin's only core import: the public root surface of
// @igorjpimenta/winch. The fallback exists for a source checkout where the
// package is not linked into node_modules; installed plugins take the first
// branch and never touch core internals.

let core;
try {
  core = await import("@igorjpimenta/winch");
} catch (err) {
  if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
  try {
    core = await import("../../../../src/index.js");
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

// index.js — public root exports for plugin packages. Plugins may import only
// this surface, never core internals.

export { VERSION } from "./version.js";
export { attachArtifact, inferArtifactKind } from "./store/artifacts.js";
export {
  isHitlChild,
  openHitlChildren,
  hitlParents,
  closeHitlAndFreeParents,
} from "./hitl.js";
export { depsResolved } from "./store/deps/policy.js";

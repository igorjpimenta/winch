// index.js — public root exports for plugin packages. Plugins may import only
// this surface, never core internals.

export { VERSION } from "./version.js";
export { depsResolved } from "./store/deps/policy.js";

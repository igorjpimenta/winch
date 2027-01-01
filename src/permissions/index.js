// Public surface for user-shipped permissions and profiles. Implementation
// lives in this directory, split by concern.

export {
  PermissionsError,
  defaultPermissionsPath,
  lastGoodPath,
  resolvePermissionsPath,
} from "./common.js";

export {
  compilePermissions,
  compilePermissionsText,
  parsePermissions,
} from "./compile.js";

export { createToolSurface } from "./surface.js";

export {
  PermissionsManager,
  createPermissionsManager,
  loadPermissionsForCli,
} from "./lifecycle.js";

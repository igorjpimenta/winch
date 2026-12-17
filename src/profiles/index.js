// Public surface for user-shipped profiles. Implementation lives in this
// directory, split by concern.

export {
  ProfileError,
  defaultProfilesPath,
  lastGoodPath,
  resolveProfilesPath,
} from "./common.js";

export {
  compileProfiles,
  compileProfilesText,
  parseProfiles,
} from "./compile.js";

export { createToolSurface } from "./surface.js";

export {
  ProfilesManager,
  createProfilesManager,
  loadProfilesForCli,
} from "./lifecycle.js";

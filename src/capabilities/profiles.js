// Public surface for user-shipped capability profiles. Implementation lives
// in ./profiles/ split by concern.

export {
  ProfileError,
  defaultProfilesPath,
  lastGoodPath,
  resolveProfilesPath,
} from "./profiles/common.js";

export {
  compileProfiles,
  compileProfilesText,
  parseProfiles,
} from "./profiles/compile.js";

export {
  ProfilesManager,
  createProfilesManager,
  loadProfilesForCli,
} from "./profiles/lifecycle.js";

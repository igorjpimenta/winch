// The scratch-home contract: callers set HOME to point the process at a
// throwaway tree. POSIX os.homedir() honors HOME; Windows resolves USERPROFILE
// and ignores it, so every default home reads through the env first.
import os from "node:os";

export function currentHome() {
  const home = process.env.HOME;
  return typeof home === "string" && home.trim() !== "" ? home : os.homedir();
}

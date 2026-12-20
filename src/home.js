// Windows resolves USERPROFILE and ignores HOME, so the env decides first.
import os from "node:os";

export function currentHome() {
  const home = process.env.HOME;
  return typeof home === "string" && home.trim() !== "" ? home : os.homedir();
}

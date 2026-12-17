import { randomBytes } from "node:crypto";

export function createSessionId(prefix = "ses_tui_") {
  return `${prefix}${randomBytes(12).toString("hex")}`;
}

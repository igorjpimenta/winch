import { randomBytes } from "node:crypto";

const ALPHABET = "abcdefghijkmnopqrstuvwxyz23456789";

function suffix(len = 8) {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

// Item ids are opaque: they carry no rank or kind. `items.kind` is the only
// discriminator; nothing in winch may parse a prefix.
export function newItemId() { return `ITM-${suffix()}`; }
export function newAttemptId() { return `ATT-${suffix()}`; }
export function newSessionId() { return `SES-${suffix()}`; }
export function newArtifactId() { return `ART-${suffix()}`; }
export function newAdmissionId() { return `ADM-${suffix()}`; }
// A workspace and the worktree it holds are entities with their own identity:
// the worktree is keyed to the directory, not to the task that happens to own
// it today.
export function newWorkspaceId() { return `WS-${suffix()}`; }
export function newCheckoutId() { return `CHK-${suffix()}`; }
export function newMcpTokenId() { return `MTK-${suffix()}`; }
export function newApprovalId() { return `APR-${suffix()}`; }
export function newRuntimeId() { return `SRV-${suffix()}`; }
